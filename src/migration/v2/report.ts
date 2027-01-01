/**
 * What the rules of the Rails transform did: `migration-report.json`, its
 * counts and the limits that stop a run. Everything here is ids, codes and
 * counts, never a value or a name. "Rows" are always distinct source rows,
 * and one tally counts them for the report, the console and the limits.
 */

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

/** The source rows of one part of the report. */
export interface RepairTotals {
  /** Source rows, each counted once. */
  rows: number;
  /** Rows that count toward the limits; the others only follow from another row. */
  counted: number;
  /** Rows by what the rules did; a row with two actions is in both. */
  repaired: number;
  inactive: number;
  leftOut: number;
  archived: number;
}

export type RepairReportRow = Omit<Repair, 'communityId'>;

/**
 * `incomplete`: the source is not declared complete, so accounts were compared
 * only with the accounts the capture holds.
 */
export type AccountComparison = 'complete' | 'incomplete';

/** What the report says beside the rows. */
export interface ReportNotes {
  /** Selected communities that had no active administrator in V1. */
  communitiesWithoutAdmin: readonly number[];
  accountComparison: AccountComparison;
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
  operator: {
    rows: RepairReportRow[];
    totals: RepairTotals;
    byCode: Record<string, number>;
  };
  /** Rows by code, over both parts. */
  byCode: Record<string, number>;
  totals: RepairTotals;
  /** Not source rows: no total includes them. */
  communitiesWithoutAdmin: Array<{
    communityId: number;
    code: 'community_without_admin';
  }>;
  accountComparison: AccountComparison;
}

/** The counts of the report, as the manifest and the console give them. */
export interface RepairCounts {
  totals: RepairTotals;
  operator: RepairTotals;
  byCode: Record<string, number>;
  operatorByCode: Record<string, number>;
  /** For each community the rules touched: its rows and its counted rows. */
  communities: Array<{ communityId: number; rows: number; counted: number }>;
  communitiesWithoutAdmin: number;
  accountComparison: AccountComparison;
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

const textCompare = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

interface Tally {
  /** `table#id` of the rows, in each of the ways they are counted. */
  rows: Set<string>;
  counted: Set<string>;
  actions: Record<RepairAction, Set<string>>;
  codes: Map<string, Set<string>>;
  /** Counted rows by table. */
  tables: Map<string, Set<string>>;
}

function tallyOf(entries: readonly Repair[]): Tally {
  const tally: Tally = {
    rows: new Set(),
    counted: new Set(),
    actions: {
      repaired: new Set(),
      inactive: new Set(),
      left_out: new Set(),
      archived: new Set(),
    },
    codes: new Map(),
    tables: new Map(),
  };
  const add = (map: Map<string, Set<string>>, key: string, row: string) =>
    map.set(key, (map.get(key) ?? new Set()).add(row));
  for (const entry of entries) {
    const row = entry.table + '#' + entry.id;
    tally.rows.add(row);
    tally.actions[entry.action].add(row);
    add(tally.codes, entry.code, row);
    if (entry.counted) {
      tally.counted.add(row);
      add(tally.tables, entry.table, row);
    }
  }
  return tally;
}

const totalsOf = ({ rows, counted, actions }: Tally): RepairTotals => ({
  rows: rows.size,
  counted: counted.size,
  repaired: actions.repaired.size,
  inactive: actions.inactive.size,
  leftOut: actions.left_out.size,
  archived: actions.archived.size,
});

const byName = (map: Map<string, Set<string>>): Array<[string, number]> =>
  [...map]
    .sort(([a], [b]) => textCompare(a, b))
    .map(([name, rows]) => [name, rows.size]);

function byCommunity(repairs: readonly Repair[]): Map<number, Repair[]> {
  const parts = new Map<number, Repair[]>();
  for (const entry of repairs) {
    if (entry.communityId === null) continue;
    const part = parts.get(entry.communityId);
    if (part) part.push(entry);
    else parts.set(entry.communityId, [entry]);
  }
  return new Map([...parts].sort(([a], [b]) => a - b));
}

const reportRow = ({
  table,
  id,
  code,
  action,
  field,
  counted,
}: Repair): RepairReportRow => ({ table, id, code, action, field, counted });

/**
 * `migration-report.json`: the rows of the rules, per community, and those of
 * no community for the operator. Ids and codes only.
 */
export function buildMigrationReport(
  repairs: readonly Repair[],
  notes: ReportNotes = {
    communitiesWithoutAdmin: [],
    accountComparison: 'complete',
  }
): MigrationReport {
  const operator = repairs.filter((entry) => entry.communityId === null);
  const operatorTally = tallyOf(operator);
  const all = tallyOf(repairs);
  return {
    communities: [...byCommunity(repairs)].map(([communityId, entries]) => ({
      communityId,
      rows: entries.map(reportRow),
      totals: totalsOf(tallyOf(entries)),
    })),
    operator: {
      rows: operator.map(reportRow),
      totals: totalsOf(operatorTally),
      byCode: Object.fromEntries(byName(operatorTally.codes)),
    },
    byCode: Object.fromEntries(byName(all.codes)),
    totals: totalsOf(all),
    communitiesWithoutAdmin: notes.communitiesWithoutAdmin.map(
      (communityId) => ({ communityId, code: 'community_without_admin' })
    ),
    accountComparison: notes.accountComparison,
  };
}

export function repairCounts(report: MigrationReport): RepairCounts {
  return {
    totals: report.totals,
    operator: report.operator.totals,
    byCode: report.byCode,
    operatorByCode: report.operator.byCode,
    communities: report.communities.map(({ communityId, totals }) => ({
      communityId,
      rows: totals.rows,
      counted: totals.counted,
    })),
    communitiesWithoutAdmin: report.communitiesWithoutAdmin.length,
    accountComparison: report.accountComparison,
  };
}

/**
 * The communities with more repaired or left-out rows than the limits allow
 * (owner decision 2027-01-01): a sign that something is wrong in the source,
 * to be corrected in V1. The owner can approve one exact count for one
 * community; any other count stops.
 */
export function checkLimits(input: {
  repairs: readonly Repair[];
  /** All source rows a community has, by table: what the 2 % compares with. */
  sizes: ReadonlyMap<number, ReadonlyMap<string, number>>;
  /** Every community of the source. */
  communities: ReadonlyMap<number, { selected: boolean }>;
  acceptRepairs?: Readonly<Record<string, number>>;
}): OverLimit[] {
  const { sizes, communities } = input;
  const accepted = input.acceptRepairs ?? {};
  const over: OverLimit[] = [];
  const parts = byCommunity(input.repairs.filter((entry) => entry.counted));
  for (const [communityId, entries] of parts) {
    const tally = tallyOf(entries);
    const count = tally.rows.size;
    const found = {
      communityId,
      count,
      codes: Object.fromEntries(byName(tally.codes)),
    };
    const approved = accepted[String(communityId)];
    if (approved !== undefined) {
      if (approved !== count) over.push({ ...found, approved });
      continue;
    }
    if (count > REPAIR_ROW_LIMIT) {
      over.push(found);
      continue;
    }
    const share = byName(tally.tables)
      .map(([name, counted]) => ({
        name,
        counted,
        source: Math.max(sizes.get(communityId)?.get(name) ?? 0, counted),
      }))
      .find(
        ({ counted, source }) =>
          counted >= REPAIR_SHARE_MINIMUM &&
          counted * 100 > source * REPAIR_SHARE_PERCENT
      );
    if (share) over.push({ ...found, table: share });
  }
  // The approved count is exact, also for a selected community the rules did
  // not touch. An id the source does not have is a mistake on the command line.
  for (const id of Object.keys(accepted).sort(
    (a, b) => Number(a) - Number(b)
  )) {
    const communityId = Number(id);
    const approved = accepted[id] as number;
    const community = communities.get(communityId);
    if (!community) {
      throw new Error(
        '--accept-repairs names community ' +
          id +
          ', which the source does not have'
      );
    }
    if (community.selected && !parts.has(communityId) && approved !== 0) {
      over.push({ communityId, count: 0, codes: {}, approved });
    }
  }
  return over.sort((a, b) => a.communityId - b.communityId);
}
