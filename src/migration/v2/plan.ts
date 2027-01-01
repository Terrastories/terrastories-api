/**
 * Pure Rails -> canonical V2 transform planning (PLAN §3).
 *
 * Reads a verified Stage-1 bundle and produces canonical rows, archive
 * entries, per-row dispositions, MANUAL items and warnings. Nothing here
 * touches a target database, so planning is deterministic and testable.
 *
 * Rules: nothing is dropped silently (every source row has exactly one status);
 * defaults are recorded (TRANSFORM_DEFAULT) with a warning; identifiers are
 * never invented. Three owner decisions are exceptions to "as it was": a
 * private community without a slug gets one derived from its name
 * (2026-12-24), a story without a known audience is imported as `editors`,
 * which is who saw it in Rails (2026-12-31), and a row that cannot be mapped
 * as it is is changed or left out by a rule instead of stopping the run
 * (2027-01-01, docs/RAILS-MIGRATION.md "Rows that a rule changed"). A rule
 * never guesses and never gives anybody more access than in Rails: it empties
 * or leaves out, keeps the original in the restricted archive and reports the
 * row. What a rule does not cover stays MANUAL: the row stays out of the
 * canonical set and the run fails unless the operator passes allow-manual.
 */
import { createHash } from 'node:crypto';
import {
  communityVisibilityToPhysical,
  storyVisibilityToPhysical,
  type StoryVisibility,
} from '../../policy/canonical-state.js';
import {
  BCRYPT_HASH_PATTERN,
  RAILS_BCRYPT_ALGORITHM,
  isCanonicalBcryptSalt,
  isStoredBcryptCost,
} from '../../shared/auth-policy.js';
import { InvalidDescriptionError } from '../../shared/errors/index.js';
import { deriveTopicNormalized } from '../../shared/utils/derived-columns.js';
import {
  DESCRIPTION_MAX_LENGTH,
  descriptionPlainText,
  descriptionTextWithoutMarkup,
  sanitizeDescriptionForMigration,
  textAsDescription,
} from '../../shared/utils/safe-description.js';
import {
  PROTOMAPS_BASEMAP_STYLE_MAX_LENGTH,
  isValidProtomapsApiKey,
  sanitizeMapboxStyleUrl,
  sanitizePublicMapboxToken,
} from '../../shared/utils/map-config.js';
import { normalizeSearchText } from '../../shared/utils/search-normalize.js';
import { storySlugBase } from '../../shared/utils/story-slug.js';
import { isSafeExternalMediaUrl } from '../../shared/schemas/public-content.js';
import { createCommunitySchema } from '../../shared/schemas/communities.js';
import type { SourceRow, VerifiedBundle } from './bundle-reader.js';
import {
  UserAssignmentError,
  type UserAssignment,
} from './user-assignments.js';
import {
  COLUMN_DISPOSITIONS,
  KNOWN_FLIPPER_KEYS,
  classifyAttachment,
  RAILS_MAP_PROJECTIONS,
} from './dispositions.js';

export type RowStatus =
  | 'imported'
  | 'not_selected'
  | 'manual'
  | 'excluded_dependency'
  | 'archived'
  | 'pending_media_slice';

export const ROW_STATUSES: readonly RowStatus[] = [
  'imported',
  'not_selected',
  'manual',
  'excluded_dependency',
  'archived',
  'pending_media_slice',
];

type Rejected = Exclude<RowStatus, 'imported'>;

export type CanonicalValue = string | number | null;
export type CanonicalRow = Record<string, CanonicalValue>;

export const CANONICAL_TABLES = [
  'communities',
  'users',
  'places',
  'speakers',
  'stories',
  'story_places',
  'story_speakers',
  'external_media_links',
  'community_map_configs',
] as const;
export type CanonicalTable = (typeof CANONICAL_TABLES)[number];

export interface ManualItem {
  table: string;
  id: string;
  code: string;
}

export interface WarningItem {
  code: string;
  table: string;
  id: string | null;
}

export interface ArchivedRow {
  table: string;
  id: string;
  reason: string;
  row: SourceRow;
}

export interface ArchivedField {
  table: string;
  id: string;
  column: string;
  disposition: string;
  value: string;
}

/**
 * What a rule did with a source row that could not be mapped as it was.
 *
 * - `repaired`: imported with the field changed or left empty;
 * - `inactive`: an account that is imported, but cannot sign in until an
 *   administrator gives it an identifier, a role or a code;
 * - `left_out`: a link or a reference is not imported; nothing else follows;
 * - `archived`: the row is not imported and stays in the restricted archive.
 */
export type RepairAction = 'repaired' | 'inactive' | 'left_out' | 'archived';

export interface Repair {
  table: string;
  id: string;
  code: string;
  action: RepairAction;
  /** The source column that was changed or left out; null for a whole row. */
  field: string | null;
  /** The community the row belongs to; null when it belongs to none. */
  communityId: number | null;
  /**
   * false when the row only follows from another row that a rule left out.
   * Such a row is reported, but does not count toward the limits.
   */
  counted: boolean;
}

/** The rows of one part of the report, by what the rule did. */
export interface RepairTotals {
  /** Source rows, each counted once. */
  rows: number;
  /** Rows that count toward the limits; the others only follow from another row. */
  counted: number;
  repaired: number;
  inactive: number;
  leftOut: number;
  archived: number;
}

export interface RepairReportRow {
  table: string;
  id: string;
  code: string;
  action: RepairAction;
  field: string | null;
  counted: boolean;
}

/** `migration-report.json`: what the rules did, without any value or name. */
export interface MigrationReport {
  /** One entry per community that has rows, by community id. */
  communities: Array<{
    communityId: number;
    rows: RepairReportRow[];
    totals: RepairTotals;
  }>;
  /** Rows that belong to no community; for the operator. */
  operator: { rows: RepairReportRow[]; totals: RepairTotals };
  /** Rows by code, over both parts. */
  byCode: Record<string, number>;
  totals: RepairTotals;
}

/** A community with more repaired or left-out rows than the limits allow. */
export interface OverLimit {
  communityId: number;
  /** Source rows of the community that a rule repaired or left out. */
  count: number;
  /** Its counted rows by code. */
  codes: Record<string, number>;
  /** The 2 % rule: the table, its counted rows and all its rows of the community. */
  table?: { name: string; counted: number; source: number };
  /** The count approved for the community, when that is not the count found. */
  approved?: number;
}

/** More repaired or left-out source rows of one community than this stops the run. */
export const REPAIR_ROW_LIMIT = 20;
/** From this many counted rows of one table, more than 2 % of the table stops the run. */
export const REPAIR_SHARE_MINIMUM = 5;
const REPAIR_SHARE_PERCENT = 2;

export interface TransformOptions {
  communities?: readonly string[];
  includeSystemUsers?: boolean;
  /** Owner decisions for users whose source community_id is NULL. */
  userAssignments?: readonly UserAssignment[];
  /**
   * Counts the owner approved, by community id (`--accept-repairs`). The run
   * passes only when the community has exactly that many repaired or left-out
   * rows.
   */
  acceptRepairs?: Readonly<Record<string, number>>;
}

export interface PendingAttachment {
  id: string;
  recordType: string;
  name: string;
  recordId: string;
  blobId: string;
  communityId: number | null;
  status: 'pending_media_slice' | 'not_selected';
}

export interface TransformPlan {
  selection: {
    mode: 'all' | 'community_allowlist';
    selectors: string[];
    communities: Array<{ id: number; slug: string | null }>;
    includeSystemUsers: boolean;
  };
  canonical: Record<CanonicalTable, CanonicalRow[]>;
  sourceCounts: Record<string, number>;
  statusCounts: Record<string, Record<RowStatus, number>>;
  manual: ManualItem[];
  warnings: WarningItem[];
  events: Record<string, number>;
  archivedRows: ArchivedRow[];
  archivedFields: ArchivedField[];
  pendingMedia: {
    blobs: Array<{
      id: string;
      key: string;
      byteSize: string;
      sha256: string | null;
      bundleDisposition: 'captured' | 'not_selected';
      status: 'pending_media_slice' | 'not_selected';
    }>;
    attachments: PendingAttachment[];
    /** `media` row ids reachable from a selected community. */
    mediaIds: string[];
    /** `active_storage_variant_records` ids reachable from a selected community. */
    variantIds: string[];
    /**
     * Attachments of a selected community that a rule archived or that only
     * follow from an archived row. The media stage gives them to their blob.
     */
    archivedAttachments: Array<{ id: string; blobId: string }>;
  };
  /** Every row a rule changed or left out, sorted by community, table, id and field. */
  repairs: Repair[];
  /** Communities over the limits, after the approved counts; the run stops on any. */
  overLimit: OverLimit[];
  flipper: Array<{ key: string; enabled: boolean; disposition: string }>;
  unknownTables: string[];
  unregisteredColumns: string[];
  curriculumUseDetected: number;
  idRemaps: Record<string, Array<{ from: string; to: string }>>;
  /**
   * Highest source id per canonical table (including rows left out of the
   * canonical set), so new rows never reuse a legacy id.
   */
  sequenceFloors: Record<string, number>;
  /** Owner assignments and the resulting user status; only when given. */
  userAssignments?: Array<UserAssignment & { status: RowStatus }>;
}

const ROLE_MAP: Record<string, string> = {
  '0': 'member',
  '1': 'editor',
  '2': 'admin',
  '3': 'viewer',
  '100': 'super_admin',
};

const PERMISSION: Record<string, StoryVisibility> = {
  '0': 'public',
  '1': 'community',
  '2': 'editors',
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function toId(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const parsed = Number(value);
  return parsed <= Number.MAX_SAFE_INTEGER ? parsed : null;
}

function parseBool(value: string | null | undefined): boolean | null {
  if (value === 'true' || value === 't') return true;
  if (value === 'false' || value === 'f') return false;
  return null;
}

interface ParsedTimestamp {
  ms: number;
  subMillisecond: boolean;
}

function parseTimestamp(
  value: string | null | undefined
): ParsedTimestamp | null {
  if (value === null || value === undefined) return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(
      value
    );
  if (!match) return null;
  const [, y, mo, d, h, mi, s, frac = ''] = match;
  const year = Number(y);
  // PostgreSQL has no year 0, so no target of V2 could store this date.
  if (year === 0) return null;
  // Date.UTC reads a year below 100 as 1900 + year: the year is set apart.
  const date = new Date(
    Date.UTC(year, Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
  );
  date.setUTCFullYear(year);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== Number(mo) - 1 ||
    date.getUTCDate() !== Number(d) ||
    date.getUTCHours() !== Number(h)
  ) {
    return null;
  }
  const padded = frac.padEnd(6, '0');
  return {
    ms: date.getTime() + Number(padded.slice(0, 3)),
    subMillisecond: /[1-9]/.test(padded.slice(3)),
  };
}

function parseDecimal(
  value: string | null | undefined
): number | null | 'invalid' {
  if (value === null || value === undefined) return null;
  if (!/^-?\d+(\.\d{1,6})?$/.test(value)) return 'invalid';
  return Number(value);
}

function storySlug(title: string, id: number): string {
  const base = storySlugBase(title);
  return base.length > 0 ? base + '-' + id : 'story-' + id;
}

const runtimeSlug = createCommunitySchema.shape.slug.unwrap();

/**
 * Rails `Community#slug=` (downcase, strip, spaces to a separator), adapted to
 * the runtime slug rules: accents are folded, the separator is a hyphen, and
 * other characters are removed. Null when the name gives no usable slug.
 */
function slugBase(name: string): string | null {
  let base = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/[\s_-]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (base === '') return null;
  // Same prefix as the runtime generator for short or reserved names.
  // The bare word is included because a collision suffix would make it reserved.
  if (base.length < 3 || /^deprovisioned(-|$)/.test(base)) {
    base = 'community-' + base;
  }
  base = base.slice(0, runtimeSlug.maxLength ?? undefined).replace(/-$/, '');
  return runtimeSlug.safeParse(base).success ? base : null;
}

/**
 * Slugs for private communities without one, assigned in source id order. A
 * generated slug never takes one that any source community already has.
 */
function generateMissingSlugs(
  communityRows: readonly SourceRow[]
): Map<SourceRow, string> {
  const taken = new Set(
    communityRows.map((row) => row.slug?.trim().toLowerCase() ?? '')
  );
  const generated = new Map<SourceRow, string>();
  for (const row of communityRows) {
    if ((row.slug?.trim() ?? '') !== '' || parseBool(row.public) !== false) {
      continue;
    }
    const base = slugBase(row.name ?? '');
    if (base === null) continue;
    let slug = base;
    for (let n = 1; taken.has(slug); n++) {
      const suffix = '-' + n;
      slug =
        base
          .slice(0, (runtimeSlug.maxLength ?? Infinity) - suffix.length)
          .replace(/-$/, '') + suffix;
    }
    taken.add(slug);
    generated.set(row, slug);
  }
  return generated;
}

function descriptionCode(outcome: 'manual' | 'too_long'): string {
  return outcome === 'too_long'
    ? 'description_exceeds_max_length'
    : 'description_unprocessable';
}

function numericCompare(left: string, right: string): number {
  const l = toId(left);
  const r = toId(right);
  if (l !== null && r !== null) return l - r;
  if (l !== null) return -1;
  if (r !== null) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function textCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

interface Entity {
  community: number | null;
  status: RowStatus;
  createdMs?: number;
}

interface CommunityInfo {
  selected: boolean;
  accepted: boolean;
}

type ScopeResult =
  | { kind: 'ok'; id: number }
  | { kind: 'skip'; status: Rejected; code: string | null };

type RefKind = 'null' | 'ok' | 'missing' | 'cross' | 'excluded';

function refOutcome(kind: 'excluded'): [Rejected, string] {
  return ['excluded_dependency', 'reference_excluded'];
}

const compareRepairs = (
  a: Pick<Repair, 'communityId' | 'table' | 'id' | 'code' | 'field'>,
  b: Pick<Repair, 'communityId' | 'table' | 'id' | 'code' | 'field'>
): number =>
  (a.communityId ?? 0) - (b.communityId ?? 0) ||
  textCompare(a.table, b.table) ||
  numericCompare(a.id, b.id) ||
  textCompare(a.code, b.code) ||
  textCompare(a.field ?? '', b.field ?? '');

/**
 * `migration-report.json`: the rows of the rules, per community, and those of
 * no community for the operator. Ids and codes only.
 */
export function buildMigrationReport(
  repairs: readonly Repair[]
): MigrationReport {
  interface Part {
    rows: RepairReportRow[];
    /** `table#id` of every row, so a row with several codes is counted once. */
    seen: Set<string>;
    totals: RepairTotals;
  }
  const part = (): Part => ({
    rows: [],
    seen: new Set(),
    totals: {
      rows: 0,
      counted: 0,
      repaired: 0,
      inactive: 0,
      leftOut: 0,
      archived: 0,
    },
  });
  const add = (to: Part, entry: Repair): void => {
    to.rows.push({
      table: entry.table,
      id: entry.id,
      code: entry.code,
      action: entry.action,
      field: entry.field,
      counted: entry.counted,
    });
    if (!to.seen.has(entry.table + '#' + entry.id)) {
      to.seen.add(entry.table + '#' + entry.id);
      to.totals.rows += 1;
      if (entry.counted) to.totals.counted += 1;
    }
    to.totals[entry.action === 'left_out' ? 'leftOut' : entry.action] += 1;
  };
  const communities = new Map<number, Part>();
  const operator = part();
  const byCode: Record<string, number> = {};
  for (const entry of repairs) {
    if (entry.communityId === null) add(operator, entry);
    else {
      let partOf = communities.get(entry.communityId);
      if (!partOf) {
        partOf = part();
        communities.set(entry.communityId, partOf);
      }
      add(partOf, entry);
    }
    byCode[entry.code] = (byCode[entry.code] ?? 0) + 1;
  }
  const totals = part().totals;
  for (const { totals: counts } of [operator, ...communities.values()]) {
    for (const key of Object.keys(counts) as Array<keyof RepairTotals>) {
      totals[key] += counts[key];
    }
  }
  return {
    communities: [...communities]
      .sort(([a], [b]) => a - b)
      .map(([communityId, { rows, totals: counts }]) => ({
        communityId,
        rows,
        totals: counts,
      })),
    operator: { rows: operator.rows, totals: operator.totals },
    byCode: Object.fromEntries(
      Object.entries(byCode).sort(([a], [b]) => textCompare(a, b))
    ),
    totals,
  };
}

export { parseTimestamp };

export function planTransform(
  bundle: VerifiedBundle,
  options: TransformOptions = {}
): TransformPlan {
  const includeSystemUsers = options.includeSystemUsers === true;
  const rowCache = new Map<string, SourceRow[]>();
  const rows = (table: string): SourceRow[] => {
    let cached = rowCache.get(table);
    if (!cached) {
      cached = bundle
        .rows(table)
        .slice()
        .sort((a, b) => numericCompare(a.id ?? '', b.id ?? ''));
      rowCache.set(table, cached);
    }
    return cached;
  };
  // Known tables keep their natural key; an unknown (custom) table has no
  // guaranteed unique column, so it is keyed by the row ordinal instead.
  const rowKey = (table: string, row: SourceRow, index: number): string =>
    knownTables.has(table)
      ? (row.id ?? row.version ?? row.key ?? String(index + 1))
      : String(index + 1);

  const canonical = Object.fromEntries(
    CANONICAL_TABLES.map((table) => [table, [] as CanonicalRow[]])
  ) as Record<CanonicalTable, CanonicalRow[]>;
  const statusCounts: Record<string, Record<RowStatus, number>> = {};
  const rowStatus = new Map<string, Map<string, RowStatus>>();
  const manual: ManualItem[] = [];
  const warnings: WarningItem[] = [];
  const events: Record<string, number> = {};
  const archivedRows: ArchivedRow[] = [];
  const archivedFields: ArchivedField[] = [];
  const repairs: Repair[] = [];
  /** Attachments a rule archived, or that follow from an archived row. */
  const archivedAttachments: Array<{ id: string; blobId: string }> = [];
  /**
   * `table#id` of the rows a rule left out, and of the rows that only follow
   * from them. The media of such an owner follows too: it is archived and
   * never stops the run.
   */
  const gone = new Set<string>();

  const event = (key: string): void => {
    events[key] = (events[key] ?? 0) + 1;
  };
  const warn = (code: string, table: string, id: string | null): void => {
    warnings.push({ code, table, id });
  };
  const setStatus = (table: string, id: string, status: RowStatus): void => {
    let byId = rowStatus.get(table);
    if (!byId) {
      byId = new Map();
      rowStatus.set(table, byId);
    }
    byId.set(id, status);
  };
  const reject = (
    table: string,
    row: SourceRow,
    status: Rejected,
    code: string | null
  ): void => {
    const id = row.id ?? '';
    setStatus(table, id, status);
    if (status === 'manual' || status === 'excluded_dependency') {
      manual.push({ table, id, code: code ?? status });
      archivedRows.push({ table, id, reason: code ?? status, row });
    }
  };
  /**
   * A rule changed a row that is imported: the original is archived, the row
   * is reported and, like every default, it has a warning.
   */
  const repaired = (
    table: string,
    row: SourceRow,
    code: string,
    field: string | null,
    communityId: number | null,
    action: 'repaired' | 'inactive' = 'repaired',
    columns: readonly string[] = []
  ): void => {
    for (const column of columns) archiveField(table, row, column, 'ARCHIVE');
    repairs.push({
      table,
      id: row.id ?? '',
      code,
      action,
      field,
      communityId,
      counted: true,
    });
    warn(code, table, row.id ?? null);
  };
  /**
   * A rule left a row out. The row is archived and reported, and does not
   * stop the run. A link is `left_out`; an account or a media row is
   * `archived`. `follows`: the row only follows from another row.
   */
  const ARCHIVED_BY_RULE = new Set([
    'users',
    'media',
    'active_storage_attachments',
    'active_storage_variant_records',
  ]);
  const leftOut = (
    table: string,
    row: SourceRow,
    code: string,
    communityId: number | null,
    field: string | null = null,
    status: 'archived' | 'excluded_dependency' = 'archived',
    follows = false
  ): void => {
    const id = row.id ?? '';
    setStatus(table, id, status);
    archivedRows.push({ table, id, reason: code, row });
    gone.add(table + '#' + id);
    if (table === 'active_storage_attachments' && row.blob_id != null) {
      archivedAttachments.push({ id, blobId: row.blob_id });
    }
    repairs.push({
      table,
      id,
      code,
      action: ARCHIVED_BY_RULE.has(table) ? 'archived' : 'left_out',
      field,
      communityId,
      counted: !follows,
    });
    warn(code, table, id);
  };
  const archiveField = (
    table: string,
    row: SourceRow,
    column: string,
    disposition: string,
    id: string = row.id ?? ''
  ): void => {
    const value = row[column];
    if (value === null || value === undefined) return;
    archivedFields.push({
      table,
      id,
      column,
      disposition,
      value,
    });
  };

  // ---- source universe -------------------------------------------------
  const knownTables = new Set(Object.keys(COLUMN_DISPOSITIONS));
  const unknownTables = bundle.tableNames.filter((t) => !knownTables.has(t));
  const sourceCounts: Record<string, number> = {};
  for (const table of bundle.tableNames) {
    sourceCounts[table] = bundle.manifest.tables[table]?.rowCount ?? 0;
  }
  // A rule leaves a row out because another row is absent only when the source
  // is complete (owner decision 2027-01-01). A partial capture
  // (community_allowlist) is for staging and rehearsal only; there such a row
  // stays MANUAL as before.
  const completeSource = bundle.manifest.complete === true;

  // ---- community selection ---------------------------------------------
  const communityRows = rows('communities');
  const selectors = [...new Set(options.communities ?? [])].sort();
  const selectedIds = new Set<number>();
  for (const selector of selectors) {
    // Same resolution as Stage 1: an existing numeric id wins; otherwise the
    // slug must match exactly one community.
    let matches: SourceRow[] = [];
    if (/^\d+$/.test(selector)) {
      matches = communityRows.filter((row) => row.id === selector);
    }
    if (matches.length === 0) {
      matches = communityRows.filter((row) => (row.slug ?? null) === selector);
    }
    if (matches.length === 0) {
      throw new Error(
        'Community selector matched no source community: ' + selector
      );
    }
    if (matches.length > 1) {
      throw new Error(
        'Community selector is ambiguous (' +
          matches.length +
          ' matches): ' +
          selector +
          '; specify the numeric community id instead'
      );
    }
    const id = toId(matches[0]!.id);
    if (id !== null) selectedIds.add(id);
  }
  const allMode = selectors.length === 0;
  // A partial (community_allowlist) capture is incomplete source data: a full
  // run over it would silently look like a whole-instance migration.
  if (bundle.manifest.complete !== true) {
    if (allMode) {
      throw new Error(
        'Bundle is a partial capture (manifest complete is not true); a full run is refused. Pass --community limited to communities captured in the bundle'
      );
    }
    const captured = new Set(
      (bundle.manifest.blobSelection?.communities ?? []).map((c) =>
        String(c.id)
      )
    );
    for (const id of selectedIds) {
      if (!captured.has(String(id))) {
        throw new Error(
          'Selected community ' +
            id +
            ' is outside the partial bundle capture selection; recapture it or select only captured communities'
        );
      }
    }
  }
  const communityInfo = new Map<number, CommunityInfo>();

  interface Description {
    html: string | null;
    plain: string | null;
    /** The sanitizer could not process the markup: only the text is kept. */
    unprocessable: boolean;
  }
  const descriptionOf = (html: string, unprocessable: boolean): Description => {
    if (html === '') return { html: null, plain: null, unprocessable };
    const plain = descriptionPlainText(html).trim();
    return { html, plain: plain === '' ? null : plain, unprocessable };
  };
  const describe = (
    table: string,
    row: SourceRow,
    column: string
  ): Description | 'manual' | 'too_long' => {
    const raw = row[column];
    if (raw === null || raw === undefined || raw.trim() === '') {
      return { html: null, plain: null, unprocessable: false };
    }
    try {
      const sanitized = sanitizeDescriptionForMigration(raw);
      if (sanitized.changed) {
        archiveField(table, row, column, 'ARCHIVE');
        event(table + '.' + column + ':sanitized');
      }
      if (sanitized.exceedsMaxLength) return 'too_long';
      return descriptionOf(sanitized.html, false);
    } catch {
      // The sanitizer cannot process the markup (owner decision 2027-01-01):
      // keep the text without any markup. When that cannot be read or is too
      // long, the row stays MANUAL.
      let text: string;
      try {
        text = descriptionTextWithoutMarkup(raw);
      } catch (error) {
        // The text alone is too long for V2: that has its own code.
        if (
          error instanceof InvalidDescriptionError &&
          error.reason === 'MAX_LENGTH_EXCEEDED'
        ) {
          return 'too_long';
        }
        return 'manual';
      }
      const html = textAsDescription(text);
      if ([...html].length > DESCRIPTION_MAX_LENGTH) return 'too_long';
      archiveField(table, row, column, 'ARCHIVE');
      return descriptionOf(html, true);
    }
  };
  /** The row is imported with a description only its text could be kept of. */
  const descriptionRepaired = (
    table: string,
    row: SourceRow,
    column: string,
    description: Description,
    communityId: number
  ): void => {
    if (description.unprocessable) {
      repaired(table, row, 'description_unprocessable', column, communityId);
    }
  };

  const timestamps = (
    table: string,
    row: SourceRow,
    columns: readonly string[]
  ): number[] | null => {
    const out: number[] = [];
    for (const column of columns) {
      const parsed = parseTimestamp(row[column]);
      if (!parsed) return null;
      if (parsed.subMillisecond) {
        archiveField(table, row, column, 'ARCHIVE');
        event(table + '.' + column + ':sub_millisecond_archived');
      }
      out.push(parsed.ms);
    }
    return out;
  };

  // communities
  // Slugs for private communities that lack one. Computed over every source
  // community, selected or not, so a scoped run matches a full run.
  const generatedSlugs = generateMissingSlugs(communityRows);
  {
    interface Candidate {
      row: SourceRow;
      id: number;
      slug: string;
      /** The Rails flag is neither true nor false. */
      publicInvalid: boolean;
      description: Description;
      out: CanonicalRow;
    }
    const candidates: Candidate[] = [];
    for (const row of communityRows) {
      const id = toId(row.id);
      if (id === null) {
        reject('communities', row, 'manual', 'invalid_id');
        continue;
      }
      const selected = allMode || selectedIds.has(id);
      communityInfo.set(id, { selected, accepted: false });
      if (!selected) {
        setStatus('communities', row.id ?? '', 'not_selected');
        continue;
      }
      if (row.name === null || row.name.trim() === '') {
        reject('communities', row, 'manual', 'name_missing');
        continue;
      }
      const slug = generatedSlugs.get(row) ?? row.slug?.trim() ?? '';
      if (slug === '') {
        reject('communities', row, 'manual', 'slug_missing');
        continue;
      }
      if (slug.startsWith('deprovisioned-')) {
        reject('communities', row, 'manual', 'slug_reserved');
        continue;
      }
      // A flag that is neither true nor false gives the stricter side:
      // private (owner decision 2027-01-01).
      const isPublic = parseBool(row.public) === true;
      const publicInvalid = parseBool(row.public) === null;
      const stamps = timestamps('communities', row, [
        'created_at',
        'updated_at',
      ]);
      if (!stamps) {
        reject('communities', row, 'manual', 'timestamp_invalid');
        continue;
      }
      const description = describe('communities', row, 'description');
      if (typeof description === 'string') {
        reject('communities', row, 'manual', descriptionCode(description));
        continue;
      }
      let locale = row.locale;
      if (locale === null || locale.trim() === '') {
        locale = 'en';
        event('communities.locale:TRANSFORM_DEFAULT');
        warn('locale_defaulted', 'communities', row.id ?? null);
      }
      candidates.push({
        row,
        id,
        slug,
        publicInvalid,
        description,
        out: {
          id,
          name: row.name,
          description: description.html,
          description_plain: description.plain,
          slug,
          public_stories: communityVisibilityToPhysical(
            isPublic ? 'public' : 'private'
          )
            ? 1
            : 0,
          locale,
          is_active: 1,
          country: row.country,
          beta: parseBool(row.beta) === true ? 1 : 0,
          created_at: stamps[0] as number,
          updated_at: stamps[1] as number,
          deprovisioned_at: null,
        },
      });
    }
    const slugCounts = new Map<string, number>();
    for (const candidate of candidates) {
      slugCounts.set(candidate.slug, (slugCounts.get(candidate.slug) ?? 0) + 1);
    }
    for (const candidate of candidates) {
      if ((slugCounts.get(candidate.slug) ?? 0) > 1) {
        reject('communities', candidate.row, 'manual', 'slug_collision');
        continue;
      }
      const info = communityInfo.get(candidate.id);
      if (info) info.accepted = true;
      setStatus('communities', candidate.row.id ?? '', 'imported');
      canonical.communities.push(candidate.out);
      if (candidate.publicInvalid) {
        repaired(
          'communities',
          candidate.row,
          'public_invalid',
          'public',
          candidate.id,
          'repaired',
          ['public']
        );
      }
      descriptionRepaired(
        'communities',
        candidate.row,
        'description',
        candidate.description,
        candidate.id
      );
      if (generatedSlugs.has(candidate.row)) {
        event('communities.slug:TRANSFORM_DEFAULT');
        warn('slug_generated', 'communities', candidate.row.id ?? null);
        archiveField('communities', candidate.row, 'slug', 'ARCHIVE');
      }
      // The raw Rails beta flag is also archived as historical state (§3.1).
      archiveField('communities', candidate.row, 'beta', 'ARCHIVE');
    }
  }

  const scope = (cidText: string | null, strictMissing = true): ScopeResult => {
    const id = toId(cidText);
    const info = id === null ? undefined : communityInfo.get(id);
    if (id === null || !info) {
      if (allMode && strictMissing) {
        return { kind: 'skip', status: 'manual', code: 'community_missing' };
      }
      return { kind: 'skip', status: 'not_selected', code: null };
    }
    if (!info.selected) {
      return { kind: 'skip', status: 'not_selected', code: null };
    }
    if (!info.accepted) {
      return {
        kind: 'skip',
        status: 'excluded_dependency',
        code: 'community_excluded',
      };
    }
    return { kind: 'ok', id };
  };

  const skipRow = (
    table: string,
    row: SourceRow,
    result: Extract<ScopeResult, { kind: 'skip' }>
  ): void => {
    if (result.status === 'not_selected') {
      const id = toId(row.community_id ?? null);
      if (id === null || !communityInfo.has(id)) {
        warn('unattributed_row_not_selected', table, row.id ?? null);
      }
    }
    reject(table, row, result.status, result.code);
  };

  // ---- users -----------------------------------------------------------
  const userRows = rows('users');
  // Owner assignments: any entry that does not fit the source fails the run.
  const assignedCommunity = new Map<string, string>();
  if (options.userAssignments) {
    const sourceUsers = new Map(userRows.map((row) => [row.id ?? '', row]));
    const problems: string[] = [];
    for (const { userId, communityId } of options.userAssignments) {
      const row = sourceUsers.get(userId);
      const problem = (code: string): void => {
        problems.push('users#' + userId + ' ' + code);
      };
      if (assignedCommunity.has(userId)) problem('assignment_duplicate_user');
      if (!row) problem('assignment_unknown_user');
      else {
        if (row.community_id !== null) problem('assignment_user_has_community');
        if (row.role === '100' || parseBool(row.super_admin) === true) {
          problem('assignment_super_admin');
        }
      }
      if (!communityInfo.has(toId(communityId) ?? -1)) {
        problem('assignment_unknown_community communities#' + communityId);
      }
      assignedCommunity.set(userId, communityId);
    }
    if (problems.length > 0) throw new UserAssignmentError(problems);
  }
  // The community every later step uses for a user: the source value, or the
  // owner's assignment. Nothing below may read users.community_id directly.
  const userCommunity = new Map<string, string | null>();
  /** Accounts the plan imports as they are: the administrators among them are the ones a community must keep. */
  const signingAdmins = new Map<number, { before: number; after: number }>();
  {
    interface UserCandidate {
      row: SourceRow;
      communityId: number | null;
      emailNorm: string | null;
      usernameNorm: string | null;
      /** Why the account is imported inactive, as code and field. */
      inactive: Array<{ code: string; field: string | null }>;
      out: CanonicalRow;
    }
    const candidates: UserCandidate[] = [];
    for (const row of userRows) {
      const idText = row.id ?? '';
      const assigned = assignedCommunity.get(idText);
      const communityText = assigned ?? row.community_id;
      userCommunity.set(idText, communityText);
      const id = toId(row.id);
      if (id === null) {
        reject('users', row, 'manual', 'invalid_id');
        continue;
      }
      let communityId: number | null = null;
      if (communityText === null) {
        // A scoped run does not select system users without the option for them.
        if (!allMode && !includeSystemUsers) {
          setStatus('users', idText, 'not_selected');
          warn('system_user_not_selected', 'users', idText);
          continue;
        }
      } else {
        const result = scope(communityText);
        if (result.kind === 'skip') {
          if (assigned !== undefined && result.status === 'not_selected') {
            setStatus('users', idText, 'not_selected');
            warn('assigned_community_not_selected', 'users', idText);
          } else {
            skipRow('users', row, result);
          }
          continue;
        }
        communityId = result.id;
      }

      const role = ROLE_MAP[row.role ?? ''];
      if (
        communityId === null &&
        role === 'super_admin' &&
        !includeSystemUsers
      ) {
        // Full run: never drop a null-community account. A super_admin is
        // archived (restricted) unless system users are asked for.
        setStatus('users', idText, 'archived');
        warn('system_user_archived', 'users', idText);
        archivedRows.push({
          table: 'users',
          id: idText,
          reason: 'system_user_not_imported',
          row,
        });
        continue;
      }
      const superAdmin = parseBool(row.super_admin);
      if (superAdmin === null) {
        reject('users', row, 'manual', 'super_admin_invalid');
        continue;
      }
      if ((role === 'super_admin') !== superAdmin) {
        reject('users', row, 'manual', 'role_super_admin_contradiction');
        continue;
      }
      if (role === 'super_admin' && communityId !== null) {
        reject('users', row, 'manual', 'super_admin_has_community');
        continue;
      }
      if (role !== 'super_admin' && communityId === null) {
        // SPEC-V2 §6.2: a user without a community is imported only when the
        // owner assigns one. The account stays in the archive (owner decision
        // 2027-01-01).
        leftOut(
          'users',
          row,
          includeSystemUsers
            ? 'role_requires_community'
            : 'null_community_user',
          null
        );
        continue;
      }

      const password = row.encrypted_password;
      let verifier: string | null = null;
      let algorithm: string | null = null;
      let salt: string | null = null;
      let params: string | null = null;
      // The stricter side (owner decision 2027-01-01): a hash V2 cannot wrap
      // leaves the account without a password, inactive until an administrator
      // issues a code.
      let passwordMalformed = false;
      if (password === null || password === '') {
        warn('code_only_account', 'users', idText);
        event('users.encrypted_password:no_verifier');
      } else if (BCRYPT_HASH_PATTERN.test(password)) {
        const cost = Number(password.slice(4, 6));
        const bcryptSalt = password.slice(7, 29);
        if (!isCanonicalBcryptSalt(bcryptSalt) || !isStoredBcryptCost(cost)) {
          passwordMalformed = true;
        } else {
          // Prelogin carries no bcrypt prefix, so the client always recomputes with the
          // canonical $2b$ prefix ($2a$/$2b$/$2y$ hashes are byte-identical past it).
          // Normalize the wrapped value accordingly; the raw hash stays in the archive.
          if (!password.startsWith('$2b$'))
            event('users.encrypted_password:prefix_normalized');
          verifier = sha256Hex('$2b$' + password.slice(4));
          algorithm = RAILS_BCRYPT_ALGORITHM;
          salt = bcryptSalt;
          params = JSON.stringify({ cost });
        }
      } else {
        passwordMalformed = true;
      }

      const stamps = timestamps('users', row, ['created_at', 'updated_at']);
      if (!stamps) {
        reject('users', row, 'manual', 'timestamp_invalid');
        continue;
      }

      let email: string | null = row.email;
      if (email !== null && email.trim() === '') email = null;
      if (email === null) event('users.email:null');
      let username: string | null = row.username;
      if (username === null || username === '') {
        username = null;
        event('users.username:blank_to_null');
      }
      const displayName =
        row.name !== null && row.name.trim() !== '' ? row.name : null;
      const emailNorm = email === null ? null : normalizeSearchText(email);
      const usernameNorm =
        username === null ? null : normalizeSearchText(username);

      // A role V2 does not know is the least the person could be: an inactive
      // viewer, until an administrator of the community sets the role.
      const inactive: UserCandidate['inactive'] = [];
      if (role === undefined) {
        inactive.push({
          code: row.role === null ? 'role_missing' : 'role_unknown',
          field: 'role',
        });
      }
      if (passwordMalformed) {
        inactive.push({
          code: 'password_hash_malformed',
          field: 'encrypted_password',
        });
      }

      candidates.push({
        row,
        communityId,
        emailNorm,
        usernameNorm,
        inactive,
        out: {
          id,
          email,
          username,
          display_name: displayName,
          // Non-secret deterministic placeholder; the wrapped verifier lives in
          // the canonical verifier columns and the raw hash only in the archive.
          password_hash: sha256Hex('rails-migration-placeholder:' + id),
          password_verifier: verifier,
          password_algorithm: algorithm,
          password_salt: salt,
          password_params: params,
          username_normalized: usernameNorm,
          email_normalized: emailNorm,
          first_name: '',
          last_name: '',
          role: role ?? 'viewer',
          community_id: communityId,
          is_active: 1,
          created_at: stamps[0] as number,
          updated_at: stamps[1] as number,
        },
      });
    }

    // A null-community super_admin shares the login namespace with every
    // community user at runtime (loginCandidates without a slug), so a shared
    // email would leave the super_admin unable to log in. It stays MANUAL.
    const flagged = new Map<string, string>();
    const emailOwners = new Map<string, UserCandidate[]>();
    for (const candidate of candidates) {
      if (candidate.emailNorm !== null) {
        emailOwners.set(candidate.emailNorm, [
          ...(emailOwners.get(candidate.emailNorm) ?? []),
          candidate,
        ]);
      }
    }
    for (const group of emailOwners.values()) {
      const hasSystem = group.some((c) => c.communityId === null);
      const hasCommunity = group.some((c) => c.communityId !== null);
      if (hasSystem && hasCommunity) {
        for (const c of group) {
          flagged.set(c.row.id ?? '', 'super_admin_email_collision');
        }
      }
    }

    // identity collisions (SPEC-V2 §6.2, owner decision 2027-01-01): nobody
    // wins. A disputed identifier is removed from every account of the
    // conflict, the same kind among themselves and a username that is the
    // email of another account. What is left is looked at again, until
    // nothing changes: removing one identifier never leaves a conflict.
    const importable = candidates.filter(
      (candidate) => !flagged.has(candidate.row.id ?? '')
    );
    const email = importable.map((candidate) => candidate.emailNorm);
    const username = importable.map((candidate) => candidate.usernameNorm);
    /** The code that removed the identifier, per account. */
    const emailRemoved: Array<string | null> = email.map(() => null);
    const usernameRemoved: Array<string | null> = username.map(() => null);
    for (;;) {
      const disputes: Array<[number, 'email' | 'username', string]> = [];
      const sameEmail = new Map<string, number[]>();
      const sameUsername = new Map<string, number[]>();
      const emailHolders = new Map<string, number[]>();
      const usernameHolders = new Map<string, number[]>();
      const join = (map: Map<string, number[]>, key: string, index: number) =>
        map.set(key, [...(map.get(key) ?? []), index]);
      importable.forEach((_candidate, index) => {
        // A username is unique everywhere; an email inside one community.
        if (email[index] !== null) {
          const key = email[index] as string;
          join(
            sameEmail,
            String(importable[index]!.communityId) + ':' + key,
            index
          );
          join(emailHolders, key, index);
        }
        if (username[index] !== null) {
          const key = username[index] as string;
          join(sameUsername, key, index);
          join(usernameHolders, key, index);
        }
      });
      const dispute = (
        index: number,
        kind: 'email' | 'username',
        code: string
      ): void => {
        const removed = kind === 'email' ? emailRemoved : usernameRemoved;
        // The code that disputed the identifier first names it.
        if (removed[index] === null) removed[index] = code;
        else if (removed[index] !== code) return;
        disputes.push([index, kind, code]);
      };
      for (const group of sameEmail.values()) {
        if (group.length > 1) {
          for (const index of group) dispute(index, 'email', 'email_collision');
        }
      }
      for (const group of sameUsername.values()) {
        if (group.length > 1) {
          for (const index of group)
            dispute(index, 'username', 'username_collision');
        }
      }
      for (const [norm, emails] of emailHolders) {
        const usernames = usernameHolders.get(norm);
        // Only when another account holds the other kind.
        if (!usernames || new Set([...emails, ...usernames]).size < 2) continue;
        for (const index of emails) {
          dispute(index, 'email', 'identifier_cross_kind_collision');
        }
        for (const index of usernames) {
          dispute(index, 'username', 'identifier_cross_kind_collision');
        }
      }
      if (disputes.length === 0) break;
      for (const [index, kind] of disputes) {
        if (kind === 'email') email[index] = null;
        else username[index] = null;
      }
    }

    for (const candidate of candidates) {
      const code = flagged.get(candidate.row.id ?? '');
      if (code !== undefined) reject('users', candidate.row, 'manual', code);
    }
    for (const [index, candidate] of importable.entries()) {
      const idText = candidate.row.id ?? '';
      const out = candidate.out;
      const { communityId } = candidate;
      const removedEmail = emailRemoved[index];
      const removedUsername = usernameRemoved[index];
      if (removedEmail !== null) {
        out.email = null;
        out.email_normalized = null;
        archiveField('users', candidate.row, 'email', 'ARCHIVE');
      }
      if (removedUsername !== null) {
        out.username = null;
        out.username_normalized = null;
        archiveField('users', candidate.row, 'username', 'ARCHIVE');
      }
      // An account without an identifier cannot sign in until an administrator gives it one.
      const noIdentifier = email[index] === null && username[index] === null;
      const action = noIdentifier ? 'inactive' : 'repaired';
      out.is_active = noIdentifier || candidate.inactive.length > 0 ? 0 : 1;
      setStatus('users', idText, 'imported');
      canonical.users.push(out);
      if (removedEmail !== null) {
        repaired(
          'users',
          candidate.row,
          removedEmail,
          'email',
          communityId,
          action
        );
      }
      if (removedUsername !== null) {
        repaired(
          'users',
          candidate.row,
          removedUsername,
          'username',
          communityId,
          action
        );
      }
      for (const { code, field } of candidate.inactive) {
        repaired('users', candidate.row, code, field, communityId, 'inactive');
      }
      if (out.role === 'admin' && communityId !== null) {
        const admins = signingAdmins.get(communityId) ?? {
          before: 0,
          after: 0,
        };
        // An administrator with an identifier is one the community had. An
        // administrator that stops the run for another code is not counted.
        if (candidate.emailNorm !== null || candidate.usernameNorm !== null) {
          admins.before += 1;
        }
        // One who can sign in: active, with an identifier and a password.
        if (out.is_active === 1 && out.password_verifier !== null) {
          admins.after += 1;
        }
        signingAdmins.set(communityId, admins);
      }
      if (assignedCommunity.has(idText)) {
        // Keep the raw row: the archive must show the source had no community.
        archivedRows.push({
          table: 'users',
          id: idText,
          reason: 'community_assigned_by_owner',
          row: candidate.row,
        });
      }
      for (const [column, disposition] of [
        ['encrypted_password', 'ARCHIVE_RESTRICTED'],
        ['reset_password_token', 'ARCHIVE_RESTRICTED'],
        ['reset_password_sent_at', 'ARCHIVE'],
        ['remember_created_at', 'ARCHIVE'],
        ['sign_in_count', 'ARCHIVE'],
        ['current_sign_in_at', 'ARCHIVE'],
        ['last_sign_in_at', 'ARCHIVE'],
        ['current_sign_in_ip', 'ARCHIVE_RESTRICTED'],
        ['last_sign_in_ip', 'ARCHIVE_RESTRICTED'],
        ['role', 'ARCHIVE'],
        ['super_admin', 'ARCHIVE'],
      ] as const) {
        archiveField('users', candidate.row, column, disposition);
      }
    }

    // A community must keep an active administrator who can sign in. When its
    // administrators had an identifier and none of them can, the rules would
    // lock the community out: that stops the run, to be corrected in V1.
    for (const [communityId, { before, after }] of signingAdmins) {
      const info = communityInfo.get(communityId);
      if (before > 0 && after === 0 && info?.accepted) {
        manual.push({
          table: 'communities',
          id: String(communityId),
          code: 'no_active_admin',
        });
      }
    }
  }

  // ---- reference check ---------------------------------------------------
  const refCheck = (
    map: Map<number, Entity>,
    refText: string | null,
    community: number,
    invalidIds?: ReadonlySet<string>
  ): RefKind => {
    if (refText === null) return 'null';
    const id = toId(refText);
    const entity = id === null ? undefined : map.get(id);
    // A row rejected as `invalid_id` exists in the source but not in the map.
    if (!entity) return invalidIds?.has(refText) ? 'excluded' : 'missing';
    if (entity.community !== community) return 'cross';
    if (entity.status !== 'imported') return 'excluded';
    return 'ok';
  };

  // A reference a rule left out of a row that is imported. The record stays;
  // only the reference goes.
  const referenceLeftOut = (
    table: string,
    row: SourceRow,
    code: string,
    column: string,
    communityId: number
  ): void => {
    repairs.push({
      table,
      id: row.id ?? '',
      code,
      action: 'left_out',
      field: column,
      communityId,
      counted: true,
    });
    warn(code, table, row.id ?? null);
  };
  // Rails declares these references `optional: true` with no foreign key and
  // serves the row with the field nil when the target is gone, so the column is
  // imported as NULL and the source id is kept in the archive.
  const clearReference = (
    table: string,
    row: SourceRow,
    column: string,
    check: 'missing' | 'cross',
    communityId: number
  ): void => {
    archiveField(table, row, column, 'ARCHIVE');
    if (check === 'cross') {
      // A row of another community cannot be linked (SPEC-V2 §6.3). The
      // reference is left out; the record and its audience stay (owner
      // decision 2027-01-01).
      event(table + '.' + column + ':reference_cross_community');
      referenceLeftOut(
        table,
        row,
        'cross_community_reference',
        column,
        communityId
      );
      return;
    }
    event(table + '.' + column + ':reference_missing');
    warn('optional_reference_missing:' + column, table, row.id ?? null);
    // A well formed id that no row of the complete source has: the reference
    // is surely absent (owner decision 2027-01-01). A malformed id, or one
    // looked up in a partial capture, is cleared as before and only warned.
    if (toId(row[column] ?? null) !== null && completeSource) {
      referenceLeftOut(table, row, 'dangling_reference', column, communityId);
    }
  };

  // ---- places ------------------------------------------------------------
  const placeMap = new Map<number, Entity>();
  const invalidPlaceIds = new Set<string>();
  for (const row of rows('places')) {
    const id = toId(row.id);
    if (id === null) {
      invalidPlaceIds.add(row.id ?? '');
      reject('places', row, 'manual', 'invalid_id');
      continue;
    }
    const result = scope(row.community_id);
    if (result.kind === 'skip') {
      placeMap.set(id, {
        community: toId(row.community_id),
        status: result.status,
      });
      skipRow('places', row, result);
      continue;
    }
    const stamps = timestamps('places', row, ['created_at', 'updated_at']);
    const lat = parseDecimal(row.lat);
    const long = parseDecimal(row.long);
    // A coordinate that is not a number or out of range leaves both empty:
    // a pair is what the map needs (owner decision 2027-01-01).
    const coordinateCode =
      lat === 'invalid' || long === 'invalid'
        ? 'coordinate_invalid'
        : (lat !== null && (lat < -90 || lat > 90)) ||
            (long !== null && (long < -180 || long > 180))
          ? 'coordinate_out_of_range'
          : null;
    const description = describe('places', row, 'description');
    let code: string | null = stamps ? null : 'timestamp_invalid';
    if (code === null && typeof description === 'string') {
      code = descriptionCode(description);
    }
    if (code !== null || !stamps || typeof description === 'string') {
      placeMap.set(id, { community: result.id, status: 'manual' });
      reject('places', row, 'manual', code);
      continue;
    }
    let name = row.name;
    if (name === null) {
      name = '';
      event('places.name:TRANSFORM_DEFAULT');
      warn('name_defaulted', 'places', row.id ?? null);
    }
    placeMap.set(id, { community: result.id, status: 'imported' });
    setStatus('places', row.id ?? '', 'imported');
    canonical.places.push({
      id,
      name,
      description: description.html,
      description_plain: description.plain,
      community_id: result.id,
      latitude: coordinateCode === null ? (lat as number | null) : null,
      longitude: coordinateCode === null ? (long as number | null) : null,
      type_of_place: row.type_of_place,
      region: row.region,
      is_restricted: 0,
      created_at: stamps[0] as number,
      updated_at: stamps[1] as number,
    });
    if (coordinateCode !== null) {
      repaired(
        'places',
        row,
        coordinateCode,
        'lat,long',
        result.id,
        'repaired',
        ['lat', 'long']
      );
    }
    descriptionRepaired('places', row, 'description', description, result.id);
  }

  // ---- speakers ----------------------------------------------------------
  const speakerMap = new Map<number, Entity>();
  const invalidSpeakerIds = new Set<string>();
  for (const row of rows('speakers')) {
    const id = toId(row.id);
    if (id === null) {
      invalidSpeakerIds.add(row.id ?? '');
      reject('speakers', row, 'manual', 'invalid_id');
      continue;
    }
    const result = scope(row.community_id);
    if (result.kind === 'skip') {
      speakerMap.set(id, {
        community: toId(row.community_id),
        status: result.status,
      });
      skipRow('speakers', row, result);
      continue;
    }
    const stamps = timestamps('speakers', row, ['created_at', 'updated_at']);
    let birthDate: string | null = null;
    // A date V2 cannot store as it is is left empty (owner decision 2027-01-01).
    let birthInvalid = false;
    if (stamps && row.birthdate !== null) {
      const parsed = parseTimestamp(row.birthdate);
      if (parsed) birthDate = new Date(parsed.ms).toISOString().slice(0, 10);
      else birthInvalid = true;
    }
    let status: Rejected = 'manual';
    let code: string | null = stamps ? null : 'timestamp_invalid';
    let cleared: 'missing' | 'cross' | null = null;
    if (code === null) {
      const check = refCheck(
        placeMap,
        row.birthplace_id,
        result.id,
        invalidPlaceIds
      );
      if (check === 'missing' || check === 'cross') cleared = check;
      else if (check === 'excluded') [status, code] = refOutcome(check);
    }
    if (code !== null || !stamps) {
      speakerMap.set(id, { community: result.id, status });
      reject('speakers', row, status, code);
      continue;
    }
    let name = row.name;
    if (name === null) {
      name = '';
      event('speakers.name:TRANSFORM_DEFAULT');
      warn('name_defaulted', 'speakers', row.id ?? null);
    }
    speakerMap.set(id, { community: result.id, status: 'imported' });
    setStatus('speakers', row.id ?? '', 'imported');
    archiveField('speakers', row, 'birthdate', 'ARCHIVE');
    if (cleared !== null) {
      clearReference('speakers', row, 'birthplace_id', cleared, result.id);
    }
    canonical.speakers.push({
      id,
      name,
      community_id: result.id,
      birth_date: birthDate,
      birthplace_id: cleared !== null ? null : toId(row.birthplace_id),
      affiliation: row.speaker_community,
      created_at: stamps[0] as number,
      updated_at: stamps[1] as number,
    });
    if (birthInvalid) {
      repaired('speakers', row, 'birthdate_invalid', 'birthdate', result.id);
    }
  }

  // ---- stories -----------------------------------------------------------
  const storyMap = new Map<number, Entity>();
  const invalidStoryIds = new Set<string>();
  for (const row of rows('stories')) {
    const id = toId(row.id);
    if (id === null) {
      invalidStoryIds.add(row.id ?? '');
      reject('stories', row, 'manual', 'invalid_id');
      continue;
    }
    const result = scope(row.community_id);
    if (result.kind === 'skip') {
      storyMap.set(id, {
        community: toId(row.community_id),
        status: result.status,
      });
      skipRow('stories', row, result);
      continue;
    }
    let status: Rejected = 'manual';
    let code: string | null = null;
    // Rails reads a NULL or out-of-range permission_level as empty: the story
    // is shown to the editors and admins of its community and to nobody else.
    // That is `editors` (owner decision 2026-12-31), never public or community.
    const mapped = PERMISSION[row.permission_level ?? ''];
    const visibility = mapped ?? 'editors';
    const stamps = timestamps('stories', row, ['created_at', 'updated_at']);
    if (!stamps) code = 'timestamp_invalid';
    let interviewed: ParsedTimestamp | null = null;
    // A date V2 cannot store as it is is left empty (owner decision
    // 2027-01-01): a year of more than four digits, or no date at all.
    let dateInvalid = false;
    if (code === null && row.date_interviewed !== null) {
      interviewed = parseTimestamp(row.date_interviewed);
      if (!interviewed) dateInvalid = true;
      else if (interviewed.subMillisecond) {
        archiveField('stories', row, 'date_interviewed', 'ARCHIVE');
      }
    }
    const cleared = new Map<string, 'missing' | 'cross'>();
    if (code === null) {
      for (const [map, column, invalidIds] of [
        [placeMap, 'interview_location_id', invalidPlaceIds],
        [speakerMap, 'interviewer_id', invalidSpeakerIds],
      ] as const) {
        const check = refCheck(map, row[column] ?? null, result.id, invalidIds);
        if (check === 'missing' || check === 'cross')
          cleared.set(column, check);
        else if (check === 'excluded') {
          [status, code] = refOutcome(check);
          break;
        }
      }
    }
    const description = describe('stories', row, 'desc');
    if (code === null && typeof description === 'string') {
      code = descriptionCode(description);
    }
    if (code !== null || !stamps || typeof description === 'string') {
      storyMap.set(id, { community: result.id, status });
      reject('stories', row, status, code);
      continue;
    }
    let title = row.title;
    if (title === null) {
      title = '';
      event('stories.title:TRANSFORM_DEFAULT');
      warn('title_defaulted', 'stories', row.id ?? null);
    }
    let language = row.language;
    if (language === null) {
      language = '';
      event('stories.language:TRANSFORM_DEFAULT');
      warn('language_defaulted', 'stories', row.id ?? null);
    }
    if (mapped === undefined) {
      event('stories.permission_level:TRANSFORM_DEFAULT');
      warn('audience_defaulted', 'stories', row.id ?? null);
      // An unknown number is data; a NULL one has nothing to keep.
      archiveField('stories', row, 'permission_level', 'ARCHIVE');
    }
    const physical = storyVisibilityToPhysical(visibility);
    storyMap.set(id, {
      community: result.id,
      status: 'imported',
      createdMs: stamps[0] as number,
    });
    setStatus('stories', row.id ?? '', 'imported');
    for (const [column, check] of cleared) {
      clearReference('stories', row, column, check, result.id);
    }
    canonical.stories.push({
      id,
      title,
      description: description.html,
      description_plain: description.plain,
      slug: storySlug(title, id),
      community_id: result.id,
      created_by: null,
      is_restricted: physical.isRestricted ? 1 : 0,
      privacy_level: physical.privacyLevel,
      topic: row.topic,
      topic_normalized: deriveTopicNormalized(row.topic),
      media_urls: '[]',
      language,
      tags: '[]',
      date_interviewed: interviewed ? interviewed.ms : null,
      interview_location_id: cleared.has('interview_location_id')
        ? null
        : toId(row.interview_location_id),
      interviewer_id: cleared.has('interviewer_id')
        ? null
        : toId(row.interviewer_id),
      created_at: stamps[0] as number,
      updated_at: stamps[1] as number,
    });
    // After a rule repaired a story, its links, files and attachments are
    // imported as usual: nothing else is done here.
    if (dateInvalid) {
      repaired(
        'stories',
        row,
        'date_interviewed_invalid',
        'date_interviewed',
        result.id,
        'repaired',
        ['date_interviewed']
      );
    }
    descriptionRepaired('stories', row, 'desc', description, result.id);
  }

  // ---- story edges -------------------------------------------------------
  // A link whose story, or whose other endpoint, has no source row is left out
  // when that row is surely absent: its id is well formed and no row of the
  // complete source has it (owner decision 2027-01-01). Every row of every
  // table is looked at, also of a community that is not selected. A malformed
  // id, or the id of a row that was itself rejected, is not an orphan: the
  // link stays MANUAL. In a scoped run an orphan without an endpoint in a
  // selected community is not_selected.
  const noSourceRow = (
    map: ReadonlyMap<number, Entity>,
    refText: string | null | undefined
  ): boolean =>
    completeSource &&
    toId(refText ?? null) !== null &&
    !map.has(toId(refText ?? null) as number);
  // Rails allows a media row or a link without a story: then it has none.
  const storyAbsent = (refText: string | null | undefined): boolean =>
    completeSource && (refText === null || noSourceRow(storyMap, refText));
  const orphan = (
    table: string,
    row: SourceRow,
    survivor: number | null | undefined,
    code: string,
    surelyAbsent: boolean,
    field: string | null = null,
    follows = false
  ): void => {
    const related =
      survivor !== null &&
      survivor !== undefined &&
      communityInfo.get(survivor)?.selected === true;
    if (!(allMode || related)) {
      warn('orphan_row_not_selected', table, row.id ?? null);
      reject(table, row, 'not_selected', null);
      return;
    }
    if (surelyAbsent) {
      leftOut(
        table,
        row,
        code,
        related ? (survivor as number) : null,
        field,
        'archived',
        follows
      );
      return;
    }
    reject(table, row, 'manual', code);
  };
  const resolveStory = (
    table: string,
    row: SourceRow,
    story: Entity,
    storyId: number
  ): { storyId: number; community: number; createdMs: number } | null => {
    if (story.status === 'not_selected') {
      reject(table, row, 'not_selected', null);
      return null;
    }
    if (story.status !== 'imported' || story.community === null) {
      reject(table, row, 'excluded_dependency', 'story_excluded');
      return null;
    }
    return {
      storyId,
      community: story.community,
      createdMs: story.createdMs ?? 0,
    };
  };
  for (const [table, canonicalTable, otherMap, otherColumn] of [
    ['places_stories', 'story_places', placeMap, 'place_id'],
    ['speaker_stories', 'story_speakers', speakerMap, 'speaker_id'],
  ] as const) {
    const perStory = new Map<number, number>();
    for (const row of rows(table)) {
      const id = toId(row.id);
      if (id === null) {
        reject(table, row, 'manual', 'invalid_id');
        continue;
      }
      const storyId = toId(row.story_id);
      const story = storyId === null ? undefined : storyMap.get(storyId);
      const otherId = toId(row[otherColumn]);
      const other = otherId === null ? undefined : otherMap.get(otherId);
      if (!story || !other || storyId === null) {
        // Every endpoint that has no row must be surely absent.
        const endpointsAbsent =
          noSourceRow(storyMap, row.story_id) &&
          (other !== undefined || noSourceRow(otherMap, row[otherColumn]));
        if (!story) {
          orphan(
            table,
            row,
            other?.community,
            other ? 'story_missing' : 'orphan_edge',
            endpointsAbsent
          );
        } else {
          orphan(
            table,
            row,
            story.community,
            otherColumn === 'place_id' ? 'place_missing' : 'speaker_missing',
            noSourceRow(otherMap, row[otherColumn])
          );
        }
        continue;
      }
      const resolved = resolveStory(table, row, story, storyId);
      if (!resolved) continue;
      const check = refCheck(
        otherMap,
        row[otherColumn] ?? null,
        resolved.community
      );
      if (check === 'cross') {
        // Both endpoints must belong to one community (SPEC-V2 §6.3): the
        // edge is left out, and each record stays (owner decision 2027-01-01).
        leftOut(
          table,
          row,
          'cross_community_reference',
          resolved.community,
          otherColumn
        );
        continue;
      }
      if (check === 'excluded') {
        reject(table, row, ...refOutcome(check));
        continue;
      }
      const ordinal = perStory.get(resolved.storyId) ?? 0;
      perStory.set(resolved.storyId, ordinal + 1);
      setStatus(table, row.id ?? '', 'imported');
      canonical[canonicalTable].push({
        id,
        community_id: resolved.community,
        story_id: resolved.storyId,
        [otherColumn]: otherId,
        sort_order: ordinal,
        created_at: resolved.createdMs,
        updated_at: resolved.createdMs,
      });
    }
  }

  // media_links -> external_media_links
  {
    const perStory = new Map<number, number>();
    for (const row of rows('media_links')) {
      const id = toId(row.id);
      if (id === null) {
        reject('media_links', row, 'manual', 'invalid_id');
        continue;
      }
      const linkStoryId = toId(row.story_id);
      const linkStory =
        linkStoryId === null ? undefined : storyMap.get(linkStoryId);
      if (!linkStory || linkStoryId === null) {
        orphan(
          'media_links',
          row,
          null,
          'story_missing',
          storyAbsent(row.story_id)
        );
        continue;
      }
      const story = resolveStory('media_links', row, linkStory, linkStoryId);
      if (!story) continue;
      // A link without a usable URL is left out (owner decision 2027-01-01).
      if (row.url === null || row.url.trim() === '') {
        leftOut('media_links', row, 'url_missing', story.community);
        continue;
      }
      if (row.url.length > 2048 || !isSafeExternalMediaUrl(row.url)) {
        leftOut('media_links', row, 'url_invalid', story.community);
        continue;
      }
      const stamps = timestamps('media_links', row, ['created_at']);
      if (!stamps) {
        reject('media_links', row, 'manual', 'timestamp_invalid');
        continue;
      }
      const ordinal = perStory.get(story.storyId) ?? 0;
      perStory.set(story.storyId, ordinal + 1);
      setStatus('media_links', row.id ?? '', 'imported');
      archiveField('media_links', row, 'updated_at', 'ARCHIVE');
      canonical.external_media_links.push({
        id,
        community_id: story.community,
        story_id: story.storyId,
        url: row.url,
        ordinal,
        created_at: stamps[0] as number,
      });
    }
  }

  // ---- themes -> community_map_configs ----------------------------------
  const themeRows = rows('themes');
  {
    const perCommunity = new Map<string, number>();
    for (const row of themeRows) {
      const key = row.community_id ?? 'null';
      perCommunity.set(key, (perCommunity.get(key) ?? 0) + 1);
    }
    const decimalColumns = [
      'center_lat',
      'center_long',
      'sw_boundary_lat',
      'sw_boundary_long',
      'ne_boundary_lat',
      'ne_boundary_long',
      'zoom',
      'pitch',
      'bearing',
    ] as const;
    const BOUNDS = [
      'sw_boundary_lat',
      'sw_boundary_long',
      'ne_boundary_lat',
      'ne_boundary_long',
    ] as const;
    for (const row of themeRows) {
      const id = toId(row.id);
      if (id === null) {
        reject('themes', row, 'manual', 'invalid_id');
        continue;
      }
      const result = scope(row.community_id);
      if (result.kind === 'skip') {
        skipRow('themes', row, result);
        continue;
      }
      if ((perCommunity.get(row.community_id ?? 'null') ?? 0) > 1) {
        reject('themes', row, 'manual', 'multiple_themes_for_community');
        continue;
      }
      const stamps = timestamps('themes', row, ['created_at', 'updated_at']);
      const decimals: Record<string, number | null | 'invalid'> = {};
      for (const column of decimalColumns) {
        decimals[column] = parseDecimal(row[column]);
      }
      // A setting that is not a number is left empty (owner decision
      // 2027-01-01).
      const invalidDecimals = decimalColumns.filter(
        (column) => decimals[column] === 'invalid'
      );
      for (const column of invalidDecimals) decimals[column] = null;
      const swLat = decimals.sw_boundary_lat;
      const neLat = decimals.ne_boundary_lat;
      // Southwest above northeast is no area: the four bounds are left empty.
      const boundsInverted =
        typeof swLat === 'number' && typeof neLat === 'number' && swLat > neLat;
      if (boundsInverted) {
        for (const column of BOUNDS) decimals[column] = null;
      }
      let projection: string | null = null;
      if (row.map_projection !== null) {
        const index = /^\d+$/.test(row.map_projection)
          ? Number(row.map_projection)
          : -1;
        projection = RAILS_MAP_PROJECTIONS[index] ?? null;
      }
      if (!stamps) {
        reject('themes', row, 'manual', 'timestamp_invalid');
        continue;
      }
      setStatus('themes', row.id ?? '', 'imported');
      for (const column of invalidDecimals) {
        repaired(
          'themes',
          row,
          'decimal_invalid',
          column,
          result.id,
          'repaired',
          [column]
        );
      }
      if (boundsInverted) {
        repaired(
          'themes',
          row,
          'bounds_inverted',
          BOUNDS.join(','),
          result.id,
          'repaired',
          BOUNDS
        );
      }
      // A projection V2 does not know is left empty.
      if (row.map_projection !== null && projection === null) {
        repaired(
          'themes',
          row,
          'projection_unknown',
          'map_projection',
          result.id,
          'repaired',
          ['map_projection']
        );
      }
      // Provider configuration (#277 canonical map-config): validated with the
      // same helpers the API uses. Anything not imported stays in the
      // restricted archive; credential values are never logged or warned.
      const themeId = row.id ?? '';
      const rawStyle = row.mapbox_style_url;
      const rawToken = row.mapbox_access_token;
      const rawProtomapsKey = row.protomaps_api_key;
      const style = sanitizeMapboxStyleUrl(rawStyle);
      const token = sanitizePublicMapboxToken(rawToken);
      if (rawStyle !== null && rawStyle.trim() !== '' && style === null) {
        warn('mapbox_style_url_invalid', 'themes', themeId);
      }
      if (rawToken !== null && rawToken.trim() !== '' && token === null) {
        warn('mapbox_token_not_public', 'themes', themeId);
      }
      let importedStyle = style;
      let importedToken = token;
      if ((style === null) !== (token === null)) {
        // style/token pair rule: one valid half without the other is useless
        // and risky, so import neither.
        importedStyle = null;
        importedToken = null;
        warn('mapbox_pair_incomplete', 'themes', themeId);
      }
      if (importedStyle === null) {
        archiveField('themes', row, 'mapbox_style_url', 'ARCHIVE');
      }
      if (importedToken === null) {
        archiveField(
          'themes',
          row,
          'mapbox_access_token',
          'ARCHIVE_RESTRICTED'
        );
      }
      let protomapsKey: string | null = null;
      if (rawProtomapsKey !== null && rawProtomapsKey.trim() !== '') {
        if (isValidProtomapsApiKey(rawProtomapsKey)) {
          protomapsKey = rawProtomapsKey.trim();
        } else {
          warn('protomaps_key_invalid', 'themes', themeId);
        }
      }
      if (protomapsKey === null) {
        archiveField('themes', row, 'protomaps_api_key', 'ARCHIVE_RESTRICTED');
      }
      let basemapStyle: string | null = null;
      if (row.protomaps_basemap_style !== null) {
        if (
          row.protomaps_basemap_style.length <=
          PROTOMAPS_BASEMAP_STYLE_MAX_LENGTH
        ) {
          basemapStyle = row.protomaps_basemap_style;
        } else {
          warn('protomaps_basemap_style_invalid', 'themes', themeId);
          archiveField('themes', row, 'protomaps_basemap_style', 'ARCHIVE');
        }
      }
      // Rails resets expose_mapbox_credentials when a community goes private;
      // keep the same invariant instead of importing a contradictory pair.
      const communityIsPublic =
        canonical.communities.find((c) => c.id === result.id)
          ?.public_stories === 1;
      let expose = parseBool(row.expose_mapbox_credentials) === true;
      if (expose && !communityIsPublic) {
        expose = false;
        warn('expose_mapbox_credentials_reset_private', 'themes', themeId);
      }
      for (const [column, disposition] of [
        ['id', 'ARCHIVE'],
        ['active', 'ARCHIVE'],
        ['expose_mapbox_credentials', 'ARCHIVE'],
      ] as const) {
        archiveField('themes', row, column, disposition);
      }
      canonical.community_map_configs.push({
        community_id: result.id,
        mapbox_style_url: importedStyle,
        mapbox_access_token: importedToken,
        expose_mapbox_credentials: expose ? 1 : 0,
        mapbox_3d: parseBool(row.mapbox_3d) ? 1 : 0,
        protomaps_api_key: protomapsKey,
        protomaps_basemap_style: basemapStyle,
        center_latitude: decimals.center_lat as number | null,
        center_longitude: decimals.center_long as number | null,
        south_west_latitude: decimals.sw_boundary_lat as number | null,
        south_west_longitude: decimals.sw_boundary_long as number | null,
        north_east_latitude: decimals.ne_boundary_lat as number | null,
        north_east_longitude: decimals.ne_boundary_long as number | null,
        zoom: decimals.zoom as number | null,
        pitch: decimals.pitch as number | null,
        bearing: decimals.bearing as number | null,
        three_dimensional:
          row.mapbox_3d === null ? null : parseBool(row.mapbox_3d) ? 1 : 0,
        projection,
        static_map_file_id: null,
        created_at: stamps[0] as number,
        updated_at: stamps[1] as number,
      });
    }
  }

  // ---- curriculums (archive) --------------------------------------------
  let curriculumUseDetected = 0;
  const curriculumStatus = new Map<string, RowStatus>();
  for (const row of rows('curriculums')) {
    const owner = userCommunity.get(row.user_id ?? '') ?? null;
    const result = scope(owner, false);
    // Full run: every curriculum is archived, even with a null/missing owner.
    // Scoped run: archived only when the owner's community is selected.
    const status: RowStatus =
      !allMode && result.kind === 'skip' && result.status === 'not_selected'
        ? 'not_selected'
        : 'archived';
    curriculumStatus.set(row.id ?? '', status);
    setStatus('curriculums', row.id ?? '', status);
    if (status === 'archived') {
      curriculumUseDetected += 1;
      archivedRows.push({
        table: 'curriculums',
        id: row.id ?? '',
        reason: 'archive_only_table',
        row,
      });
    }
  }
  for (const row of rows('curriculum_stories')) {
    const storyId = toId(row.story_id);
    const storyCommunity =
      storyId === null ? null : (storyMap.get(storyId)?.community ?? null);
    const storySelected =
      storyCommunity !== null &&
      communityInfo.get(storyCommunity)?.selected === true;
    const status: RowStatus =
      allMode ||
      storySelected ||
      curriculumStatus.get(row.curriculum_id ?? '') === 'archived'
        ? 'archived'
        : 'not_selected';
    setStatus('curriculum_stories', row.id ?? '', status);
    if (status === 'archived') {
      archivedRows.push({
        table: 'curriculum_stories',
        id: row.id ?? '',
        reason: 'archive_only_table',
        row,
      });
    }
  }

  // ---- operational tables ------------------------------------------------
  const flipper: TransformPlan['flipper'] = [];
  {
    const gates = rows('flipper_gates');
    for (const feature of rows('flipper_features')) {
      const key = feature.key ?? '';
      const enabled = gates.some(
        (gate) =>
          gate.feature_key === key &&
          gate.value !== null &&
          gate.value !== '' &&
          gate.value !== 'false' &&
          gate.value !== '0'
      );
      const known = KNOWN_FLIPPER_KEYS.includes(key);
      flipper.push({
        key,
        enabled,
        disposition: known ? 'IMPROVE' : enabled ? 'MANUAL' : 'ARCHIVE',
      });
      if (!known && enabled) {
        manual.push({
          table: 'flipper_features',
          id: feature.id ?? '',
          code: 'unknown_enabled_flag',
        });
      }
    }
    for (const table of [
      'flipper_features',
      'flipper_gates',
      'schema_migrations',
      'ar_internal_metadata',
    ]) {
      for (const [index, row] of rows(table).entries()) {
        const id = rowKey(table, row, index);
        setStatus(table, id, 'archived');
        archivedRows.push({ table, id, reason: 'archive_only_table', row });
      }
    }
  }
  flipper.sort((a, b) => textCompare(a.key, b.key));

  // ---- pending media (S3 slice) -----------------------------------------
  const attachments = rows('active_storage_attachments');
  const variantRecords = rows('active_storage_variant_records');
  const mediaRows = rows('media');
  const themeCommunity = new Map(
    themeRows.map((row) => [row.id ?? '', row.community_id] as const)
  );
  const mediaStory = new Map(
    mediaRows.map((row) => [row.id ?? '', row.story_id] as const)
  );
  const variantIds = new Set(variantRecords.map((row) => row.id ?? ''));
  type Owner = number | 'system' | null;
  const entityOwner = (map: Map<number, Entity>, idText: string): Owner => {
    const community = map.get(toId(idText) ?? -1)?.community ?? null;
    return community !== null && communityInfo.has(community)
      ? community
      : null;
  };
  const ownerOf = (recordType: string, recordId: string, depth = 0): Owner => {
    if (depth > 8) return null;
    switch (recordType) {
      case 'Community': {
        const id = toId(recordId);
        return id !== null && communityInfo.has(id) ? id : null;
      }
      case 'Place':
        return entityOwner(placeMap, recordId);
      case 'Speaker':
        return entityOwner(speakerMap, recordId);
      case 'User': {
        if (!userCommunity.has(recordId)) return null;
        const community = userCommunity.get(recordId) ?? null;
        if (community === null) return 'system';
        const id = toId(community);
        return id !== null && communityInfo.has(id) ? id : null;
      }
      case 'Theme': {
        const id = toId(themeCommunity.get(recordId) ?? null);
        return id !== null && communityInfo.has(id) ? id : null;
      }
      case 'Media':
        return entityOwner(storyMap, mediaStory.get(recordId) ?? '');
      case 'ActiveStorage::VariantRecord': {
        const variant = variantRecords.find((row) => row.id === recordId);
        return variant ? viaBlob(variant.blob_id ?? '', depth + 1) : null;
      }
      case 'ActiveStorage::Blob':
        return viaBlob(recordId, depth + 1);
      default:
        return null;
    }
  };
  // Whether the record that owns the media was itself imported; media of a
  // MANUAL/excluded/archived owner must not be promised to the media slice.
  const imported = (table: string, id: string): boolean =>
    rowStatus.get(table)?.get(id) === 'imported';
  const ownerImported = (
    recordType: string,
    recordId: string,
    depth = 0
  ): boolean => {
    if (depth > 8) return false;
    switch (recordType) {
      case 'Community':
        return imported('communities', recordId);
      case 'Place':
        return imported('places', recordId);
      case 'Speaker':
        return imported('speakers', recordId);
      case 'User':
        return imported('users', recordId);
      case 'Theme':
        return imported('themes', recordId);
      case 'Media':
        return imported('stories', mediaStory.get(recordId) ?? '');
      case 'ActiveStorage::VariantRecord': {
        const variant = variantRecords.find((row) => row.id === recordId);
        return variant ? blobImported(variant.blob_id ?? '', depth + 1) : false;
      }
      case 'ActiveStorage::Blob':
        return blobImported(recordId, depth + 1);
      default:
        return false;
    }
  };
  const blobImported = (blobId: string, depth: number): boolean =>
    attachments.some(
      (attachment) =>
        attachment.blob_id === blobId &&
        ownerImported(
          attachment.record_type ?? '',
          attachment.record_id ?? '',
          depth
        )
    );
  // A blob's owner is found through every attachment that uses it. Derived
  // blobs (preview_image on an ActiveStorage::Blob record, variant images on a
  // VariantRecord) are followed transitively to the original owning record.
  // When several owners exist, one in a selected community wins.
  const viaBlob = (blobId: string, depth: number): Owner => {
    let first: Owner = null;
    for (const attachment of attachments) {
      if (attachment.blob_id !== blobId) continue;
      const owner = ownerOf(
        attachment.record_type ?? '',
        attachment.record_id ?? '',
        depth
      );
      if (owner === null) continue;
      if (typeof owner === 'number' && communityInfo.get(owner)?.selected) {
        return owner;
      }
      first ??= owner;
    }
    return first;
  };
  // pending_media_slice applies only to rows reachable from a selected
  // community (the same reachability as the Stage-1 blob allowlist).
  const capturedBlobIds = new Set(
    bundle.manifest.blobs
      .filter((blob) => blob.disposition === 'captured')
      .map((blob) => blob.id)
  );
  // What a rule does with media (owner decision 2027-01-01):
  //   - a row without an attributable owner is archived, with its bytes, when
  //     its owner is surely absent from the complete source: a well formed id
  //     that no row has, a record type V2 does not know, or a blob or a
  //     variant record that nothing uses. A malformed id, or a rejected owner,
  //     is not an orphan: the row stays MANUAL;
  //   - an attachment of a selected community whose role V2 does not know is
  //     archived, with its bytes;
  //   - media of an owner that a rule left out only follows from it: it is
  //     archived and does not stop the run. Media of an owner that stopped
  //     the run for another reason still does (media_owner_not_imported).
  /** `root`: left out by a rule; `follows`: only follows such a row; null: neither. */
  type ByRule = 'root' | 'follows' | null;
  const ATTACHMENTS = 'active_storage_attachments';
  const VARIANTS = 'active_storage_variant_records';
  const attachmentsOfBlob = new Map<string, SourceRow[]>();
  for (const attachment of attachments) {
    const blobId = attachment.blob_id ?? '';
    attachmentsOfBlob.set(blobId, [
      ...(attachmentsOfBlob.get(blobId) ?? []),
      attachment,
    ]);
  }
  // Rows a rule left out, and those found to follow from one.
  const ruled = new Set(gone);
  const isGone = (table: string, id: string | null | undefined): boolean =>
    id !== null && id !== undefined && ruled.has(table + '#' + id);
  /** Every attachment that uses the blob is left out by a rule. */
  const blobRuled = (blobId: string): boolean => {
    const users = attachmentsOfBlob.get(blobId) ?? [];
    return (
      users.length > 0 && users.every((row) => isGone(ATTACHMENTS, row.id))
    );
  };
  /** The id is well formed and no row of the source has it. */
  const validAndMissing = (
    refText: string | null | undefined,
    exists: (id: string) => boolean
  ): boolean =>
    refText !== null &&
    refText !== undefined &&
    toId(refText) !== null &&
    !exists(refText);
  const byRuleOf = (table: string, row: SourceRow): ByRule => {
    if (table === 'media') {
      // A story is never left out by a rule, so a media row only follows a
      // story that stopped the run.
      return storyAbsent(row.story_id) ? 'root' : null;
    }
    if (table === VARIANTS) {
      // A variant belongs to its blob: it follows when everything on the
      // blob was left out, and is an orphan when nothing uses the blob.
      const users = attachmentsOfBlob.get(row.blob_id ?? '') ?? [];
      return users.length === 0
        ? 'root'
        : blobRuled(row.blob_id ?? '')
          ? 'follows'
          : null;
    }
    const recordType = row.record_type ?? '';
    const recordId = row.record_id ?? '';
    switch (recordType) {
      case 'Media':
        return mediaStory.has(recordId)
          ? isGone('media', recordId)
            ? 'follows'
            : null
          : validAndMissing(recordId, (id) => mediaStory.has(id))
            ? 'root'
            : null;
      case 'ActiveStorage::VariantRecord':
        return variantIds.has(recordId)
          ? isGone(VARIANTS, recordId)
            ? 'follows'
            : null
          : validAndMissing(recordId, (id) => variantIds.has(id))
            ? 'root'
            : null;
      case 'ActiveStorage::Blob':
        return blobRuled(recordId)
          ? 'follows'
          : (attachmentsOfBlob.get(recordId) ?? []).length === 0
            ? 'root'
            : null;
      case 'Place':
        return validAndMissing(recordId, (id) => placeMap.has(toId(id) ?? -1))
          ? 'root'
          : null;
      case 'Speaker':
        return validAndMissing(recordId, (id) => speakerMap.has(toId(id) ?? -1))
          ? 'root'
          : null;
      case 'Community':
        return validAndMissing(recordId, (id) =>
          communityInfo.has(toId(id) ?? -1)
        )
          ? 'root'
          : null;
      case 'User':
        return userCommunity.has(recordId)
          ? isGone('users', recordId)
            ? 'follows'
            : null
          : validAndMissing(recordId, (id) => userCommunity.has(id))
            ? 'root'
            : null;
      case 'Theme':
        // A theme that has no community is rejected itself: not an orphan.
        return validAndMissing(recordId, (id) => themeCommunity.has(id))
          ? 'root'
          : null;
      default:
        // A record type V2 does not know.
        return 'root';
    }
  };
  const followsOwner = (
    table: string,
    row: SourceRow,
    communityId: number | null,
    follows: boolean
  ): null => {
    if (follows) {
      leftOut(
        table,
        row,
        'media_owner_not_imported',
        communityId,
        null,
        'excluded_dependency',
        true
      );
    } else {
      reject(table, row, 'excluded_dependency', 'media_owner_not_imported');
    }
    return null;
  };
  const settleMedia = (
    table: string,
    row: SourceRow,
    owner: Owner,
    unattributedCode: string,
    blobId?: string | null,
    ownerIsImported = true,
    byRule: ByRule = null
  ): 'pending_media_slice' | 'not_selected' | null => {
    // Media of an owner that a rule left out follows that owner.
    const follows = byRule === 'follows';
    if (owner === null) {
      if (!follows) {
        orphan(table, row, null, unattributedCode, byRule === 'root');
      } else if (allMode) {
        followsOwner(table, row, null, true);
      } else {
        // It follows a row without an owner of its own, which a scoped run
        // leaves as not_selected: so is this one.
        warn('orphan_row_not_selected', table, row.id ?? null);
        reject(table, row, 'not_selected', null);
      }
      return null;
    }
    // pending_media_slice promises the media slice has bytes to copy; a selected
    // owner whose blob bytes are not in the bundle needs a re-capture (MANUAL).
    const bytesMissing =
      blobId !== undefined && !capturedBlobIds.has(blobId ?? '');
    if (owner === 'system') {
      if (includeSystemUsers) {
        if (!ownerIsImported) return followsOwner(table, row, null, follows);
        if (bytesMissing) {
          reject(table, row, 'manual', 'media_bytes_not_captured');
          return null;
        }
        setStatus(table, row.id ?? '', 'pending_media_slice');
        return 'pending_media_slice';
      }
      setStatus(table, row.id ?? '', 'not_selected');
      return 'not_selected';
    }
    const info = communityInfo.get(owner);
    if (!info?.selected) {
      setStatus(table, row.id ?? '', 'not_selected');
      return 'not_selected';
    }
    if (!info.accepted) {
      reject(table, row, 'excluded_dependency', 'community_excluded');
      return null;
    }
    if (!ownerIsImported) return followsOwner(table, row, owner, follows);
    if (bytesMissing) {
      reject(table, row, 'manual', 'media_bytes_not_captured');
      return null;
    }
    setStatus(table, row.id ?? '', 'pending_media_slice');
    return 'pending_media_slice';
  };
  // What a rule leaves out, or what follows from it, is looked at again until
  // nothing changes: an attachment follows a media row, and a variant record
  // or a preview follows that attachment.
  const byRule = new Map<string, ByRule>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [table, row] of [
      ...mediaRows.map((row) => ['media', row] as const),
      ...attachments.map((row) => [ATTACHMENTS, row] as const),
      ...variantRecords.map((row) => [VARIANTS, row] as const),
    ]) {
      const key = table + '#' + (row.id ?? '');
      if (byRule.has(key)) continue;
      const verdict = byRuleOf(table, row);
      // Without a complete source no row is surely absent.
      if (verdict === null || (verdict === 'root' && !completeSource)) continue;
      byRule.set(key, verdict);
      ruled.add(key);
      changed = true;
    }
  }
  const verdictOf = (table: string, row: SourceRow): ByRule =>
    byRule.get(table + '#' + (row.id ?? '')) ?? null;
  const pendingMediaIds: string[] = [];
  for (const row of mediaRows) {
    const storyId = row.story_id ?? null;
    const settled = settleMedia(
      'media',
      row,
      entityOwner(storyMap, storyId ?? ''),
      'media_story_missing',
      undefined,
      imported('stories', storyId ?? ''),
      verdictOf('media', row)
    );
    if (settled === 'pending_media_slice') pendingMediaIds.push(row.id ?? '');
  }
  const pendingAttachments: PendingAttachment[] = [];
  for (const row of attachments) {
    const recordType = row.record_type ?? '';
    const recordId = row.record_id ?? '';
    const owner = ownerOf(recordType, recordId);
    const ownerIsImported = ownerImported(recordType, recordId);
    const status = settleMedia(
      ATTACHMENTS,
      row,
      owner,
      'attachment_unattributable',
      row.blob_id,
      ownerIsImported,
      verdictOf(ATTACHMENTS, row)
    );
    if (status === null) continue;
    if (
      status === 'pending_media_slice' &&
      classifyAttachment(recordType, row.name ?? '') === null
    ) {
      leftOut(
        ATTACHMENTS,
        row,
        'attachment_role_unknown',
        typeof owner === 'number' ? owner : null
      );
      continue;
    }
    pendingAttachments.push({
      id: row.id ?? '',
      recordType,
      name: row.name ?? '',
      recordId,
      blobId: row.blob_id ?? '',
      communityId: typeof owner === 'number' ? owner : null,
      status,
    });
  }
  const pendingVariantIds: string[] = [];
  for (const row of variantRecords) {
    const variantId = row.id ?? '';
    const ownerIsImported = ownerImported(
      'ActiveStorage::VariantRecord',
      variantId
    );
    const settled = settleMedia(
      VARIANTS,
      row,
      ownerOf('ActiveStorage::VariantRecord', variantId),
      'variant_unattributable',
      undefined,
      ownerIsImported,
      verdictOf(VARIANTS, row)
    );
    if (settled === 'pending_media_slice') {
      pendingVariantIds.push(variantId);
    }
  }
  // Blob dispositions follow the transform selection, not the capture
  // selection: a captured blob is pending only when some attachment using it
  // is reachable from a selected (and accepted) community. In a full run every
  // captured blob stays pending, attributable or not.
  const reachableBlobs = new Set<string>();
  for (const attachment of attachments) {
    const owner = ownerOf(
      attachment.record_type ?? '',
      attachment.record_id ?? ''
    );
    const reachable =
      owner === 'system'
        ? includeSystemUsers
        : typeof owner === 'number' &&
          communityInfo.get(owner)?.selected === true &&
          communityInfo.get(owner)?.accepted === true;
    if (reachable) reachableBlobs.add(attachment.blob_id ?? '');
  }
  const pendingBlobs = bundle.manifest.blobs
    .map((blob) => ({
      id: blob.id,
      key: blob.key,
      byteSize: blob.byteSize,
      sha256: blob.sha256,
      bundleDisposition: blob.disposition,
      status:
        blob.disposition === 'captured' &&
        (allMode || reachableBlobs.has(blob.id))
          ? ('pending_media_slice' as const)
          : ('not_selected' as const),
    }))
    .sort((a, b) => numericCompare(a.id, b.id));
  for (const blob of pendingBlobs) {
    setStatus('active_storage_blobs', blob.id, blob.status);
  }

  // ---- unknown tables and unregistered columns ---------------------------
  for (const table of unknownTables) {
    warn('unknown_table_archived', table, null);
    for (const [index, row] of rows(table).entries()) {
      const id = rowKey(table, row, index);
      setStatus(table, id, 'archived');
      archivedRows.push({ table, id, reason: 'unknown_table', row });
    }
  }
  const unregisteredColumns: string[] = [];
  for (const table of bundle.tableNames) {
    const registry = COLUMN_DISPOSITIONS[table];
    if (!registry) continue;
    for (const column of bundle.manifest.tables[table]?.columns ?? []) {
      if (column.columnName in registry) continue;
      unregisteredColumns.push(table + '.' + column.columnName);
      warn('unregistered_column_archived', table, null);
      for (const [index, row] of rows(table).entries()) {
        const id = rowKey(table, row, index);
        if (rowStatus.get(table)?.get(id) === 'not_selected') continue;
        archiveField(table, row, column.columnName, 'ARCHIVE', id);
      }
    }
  }
  unregisteredColumns.sort();

  // ---- counts ------------------------------------------------------------
  for (const table of bundle.tableNames) {
    const counts = Object.fromEntries(
      ROW_STATUSES.map((status) => [status, 0])
    ) as Record<RowStatus, number>;
    const byId = rowStatus.get(table);
    for (const [index, row] of rows(table).entries()) {
      const status = byId?.get(rowKey(table, row, index));
      if (status === undefined) {
        throw new Error(
          'Internal error: source row without disposition (' + table + ')'
        );
      }
      counts[status] += 1;
    }
    statusCounts[table] = counts;
  }

  // ---- limits --------------------------------------------------------------
  // A community with more repaired or left-out rows than the limits allows
  // stops the run (owner decision 2027-01-01): a sign that something is wrong
  // in the source, to be corrected in V1. The owner can approve one exact
  // count for one community with --accept-repairs; any other count stops.
  const knownCommunity = (id: number | null): number | null =>
    id !== null && communityInfo.has(id) ? id : null;
  /** The community a source row of these tables belongs to. */
  const sourceCommunity = (table: string, row: SourceRow): number | null => {
    const byId = (map: ReadonlyMap<number, Entity>, text: string | null) =>
      map.get(toId(text) ?? -1);
    switch (table) {
      case 'communities':
        return knownCommunity(toId(row.id));
      case 'users':
        return knownCommunity(toId(userCommunity.get(row.id ?? '') ?? null));
      case 'places':
      case 'speakers':
      case 'stories':
      case 'themes':
        return knownCommunity(toId(row.community_id));
      case 'places_stories':
      case 'speaker_stories': {
        const story = byId(storyMap, row.story_id ?? null);
        if (story) return knownCommunity(story.community);
        const other =
          table === 'places_stories'
            ? byId(placeMap, row.place_id ?? null)
            : byId(speakerMap, row.speaker_id ?? null);
        return knownCommunity(other?.community ?? null);
      }
      case 'media_links':
      case 'media':
        return knownCommunity(
          byId(storyMap, row.story_id ?? null)?.community ?? null
        );
      case 'active_storage_attachments': {
        const owner = ownerOf(row.record_type ?? '', row.record_id ?? '');
        return typeof owner === 'number' ? knownCommunity(owner) : null;
      }
      case 'active_storage_variant_records': {
        const owner = ownerOf('ActiveStorage::VariantRecord', row.id ?? '');
        return typeof owner === 'number' ? knownCommunity(owner) : null;
      }
      default:
        return null;
    }
  };
  // The 2 % rule compares with all the rows the community has in that table.
  const sizes = new Map<number, Map<string, number>>();
  for (const table of Object.keys(COLUMN_DISPOSITIONS)) {
    for (const row of rows(table)) {
      const community = sourceCommunity(table, row);
      if (community === null) continue;
      const byTable = sizes.get(community) ?? new Map<string, number>();
      byTable.set(table, (byTable.get(table) ?? 0) + 1);
      sizes.set(community, byTable);
    }
  }
  const overLimit: OverLimit[] = [];
  {
    interface Tally {
      count: number;
      /** `table#id` of the counted rows that have the code. */
      codes: Map<string, Set<string>>;
      tables: Map<string, number>;
    }
    const tallies = new Map<number, Tally>();
    const seen = new Set<string>();
    for (const entry of repairs) {
      if (!entry.counted || entry.communityId === null) continue;
      let tally = tallies.get(entry.communityId);
      if (!tally) {
        tally = { count: 0, codes: new Map(), tables: new Map() };
        tallies.set(entry.communityId, tally);
      }
      const rowKey = entry.table + '#' + entry.id;
      // A row with several codes is one row.
      if (!seen.has(entry.communityId + '#' + rowKey)) {
        seen.add(entry.communityId + '#' + rowKey);
        tally.count += 1;
        tally.tables.set(entry.table, (tally.tables.get(entry.table) ?? 0) + 1);
      }
      const rows = tally.codes.get(entry.code) ?? new Set<string>();
      rows.add(rowKey);
      tally.codes.set(entry.code, rows);
    }
    const codesOf = (tally: Tally): Record<string, number> =>
      Object.fromEntries(
        [...tally.codes]
          .sort(([a], [b]) => textCompare(a, b))
          .map(([code, rows]) => [code, rows.size])
      );
    for (const [communityId, tally] of [...tallies].sort(([a], [b]) => a - b)) {
      const codes = codesOf(tally);
      const approved = options.acceptRepairs?.[String(communityId)];
      if (approved !== undefined) {
        if (approved !== tally.count) {
          overLimit.push({ communityId, count: tally.count, codes, approved });
        }
        continue;
      }
      if (tally.count > REPAIR_ROW_LIMIT) {
        overLimit.push({ communityId, count: tally.count, codes });
        continue;
      }
      const share = [...tally.tables]
        .sort(([a], [b]) => textCompare(a, b))
        .map(([table, counted]) => {
          const source = Math.max(
            sizes.get(communityId)?.get(table) ?? 0,
            counted
          );
          return { name: table, counted, source };
        })
        .find(
          ({ counted, source }) =>
            counted >= REPAIR_SHARE_MINIMUM &&
            counted * 100 > source * REPAIR_SHARE_PERCENT
        );
      if (share)
        overLimit.push({
          communityId,
          count: tally.count,
          codes,
          table: share,
        });
    }
    // The approved count is exact, also for a selected community the rules did
    // not touch. An id the source does not have is a mistake on the command line.
    for (const id of Object.keys(options.acceptRepairs ?? {}).sort((a, b) =>
      numericCompare(a, b)
    )) {
      const communityId = Number(id);
      const approved = options.acceptRepairs![id] as number;
      if (!communityInfo.has(communityId)) {
        throw new Error(
          '--accept-repairs names community ' +
            id +
            ', which the source does not have'
        );
      }
      if (
        communityInfo.get(communityId)?.selected === true &&
        !tallies.has(communityId) &&
        approved !== 0
      ) {
        overLimit.push({ communityId, count: 0, codes: {}, approved });
      }
    }
    overLimit.sort((a, b) => a.communityId - b.communityId);
  }

  repairs.sort(compareRepairs);

  const sequenceFloors: Record<string, number> = {};
  for (const [canonicalTable, sourceTable] of [
    ['communities', 'communities'],
    ['users', 'users'],
    ['places', 'places'],
    ['speakers', 'speakers'],
    ['stories', 'stories'],
    ['story_places', 'places_stories'],
    ['story_speakers', 'speaker_stories'],
    ['external_media_links', 'media_links'],
  ] as const) {
    let max = 0;
    for (const row of rows(sourceTable)) {
      const id = toId(row.id);
      if (id !== null && id > max) max = id;
    }
    sequenceFloors[canonicalTable] = max;
  }

  for (const table of CANONICAL_TABLES) {
    const key = table === 'community_map_configs' ? 'community_id' : 'id';
    canonical[table].sort((a, b) => (a[key] as number) - (b[key] as number));
  }
  const byKey = (
    a: { table: string; id: string | null; code: string },
    b: { table: string; id: string | null; code: string }
  ): number =>
    textCompare(
      a.table + '\x00' + (a.id ?? '') + '\x00' + a.code,
      b.table + '\x00' + (b.id ?? '') + '\x00' + b.code
    );
  manual.sort(byKey);
  warnings.sort(byKey);
  archivedRows.sort((a, b) =>
    a.table === b.table
      ? numericCompare(a.id, b.id)
      : textCompare(a.table, b.table)
  );
  archivedFields.sort((a, b) => {
    if (a.table !== b.table) return textCompare(a.table, b.table);
    if (a.id !== b.id) return numericCompare(a.id, b.id);
    return textCompare(a.column, b.column);
  });

  return {
    selection: {
      mode: allMode ? 'all' : 'community_allowlist',
      selectors,
      communities: communityRows
        .filter((row) => {
          const id = toId(row.id);
          return id !== null && communityInfo.get(id)?.selected === true;
        })
        .map((row) => ({ id: toId(row.id) as number, slug: row.slug })),
      includeSystemUsers,
    },
    canonical,
    sourceCounts,
    statusCounts,
    manual,
    warnings,
    events: Object.fromEntries(
      Object.entries(events).sort(([a], [b]) => textCompare(a, b))
    ),
    archivedRows,
    archivedFields,
    pendingMedia: {
      blobs: pendingBlobs,
      attachments: pendingAttachments,
      mediaIds: pendingMediaIds,
      variantIds: pendingVariantIds,
      archivedAttachments,
    },
    repairs,
    overLimit,
    flipper,
    unknownTables,
    unregisteredColumns,
    curriculumUseDetected,
    idRemaps: Object.fromEntries(CANONICAL_TABLES.map((t) => [t, []])),
    sequenceFloors,
    ...(options.userAssignments
      ? {
          userAssignments: options.userAssignments
            .map(({ userId, communityId }) => ({
              userId,
              communityId,
              status: rowStatus.get('users')?.get(userId) as RowStatus,
            }))
            .sort((a, b) => numericCompare(a.userId, b.userId)),
        }
      : {}),
  };
}
