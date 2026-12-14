/**
 * Post-restore step (docs/OPERATIONS-GOVERNANCE.md section 6.5).
 *
 * A restored backup carries the credential state of backup time. Run this
 * against the restored database BEFORE serving traffic:
 *   - delete every session (revocation is delete-based; a backup holds tokens
 *     the community may have revoked since);
 *   - supersede every unconsumed login code (recovery and admin_issued) and
 *     claim token, because consumption or supersession after the backup is
 *     rolled back by the restore;
 *   - delete export download tokens (short-lived, regenerable).
 * It does not and cannot restore account changes made after the backup:
 * password verifiers, roles, community membership and is_active revert to
 * backup time. Replay them from the audit log of the frozen pre-restore
 * database (replayAccountChanges on SQLite, replayAccountChangesPostgres on
 * PostgreSQL: same decisions, same steps; PostgreSQL refuses on its own in a
 * few cases, which the PostgreSQL paragraph of the runbook names).
 *
 * On PostgreSQL the frozen database must be a primary that is not a
 * replication subscriber. The proofs run inside the transactions that then
 * write and read, so the backend that answered is the one that writes and
 * reads. The restored transaction is READ COMMITTED. The four id sequences
 * (audit_entries, claim_tokens, users, communities) are locked with the
 * tables and restarted last, so an allocation made meanwhile waits for the
 * replay and ids are never reissued.
 *
 * CLI (a PostgreSQL URL is never an argument: the restored database is read
 * from DATABASE_URL and the frozen one from POST_RESTORE_FROZEN_DATABASE_URL):
 *   npx tsx scripts/ops/post-restore.ts sqlite <restored-file> [--replay-from <frozen-db> --after-audit-id <n>]
 *   DATABASE_URL=postgresql://... npx tsx scripts/ops/post-restore.ts postgres [--replay-from --after-audit-id <n> [--allow-unrelated-lineage]]
 * On PostgreSQL --replay-from is a bare switch: it takes no value.
 */
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import postgres from 'postgres';

/**
 * A refusal of this tool: its message is fixed words and ids, never a row
 * value, a connection string or the text of a driver error, so the command
 * line prints it as it is. Any other error is printed as one fixed sentence
 * (printable).
 */
export class PostRestoreRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PostRestoreRefusal';
    Object.setPrototypeOf(this, PostRestoreRefusal.prototype);
  }
}

/**
 * Audit actions that change a user row (so the change reverts on restore) and
 * how each writer stores the affected user: `user.*` entries list the target
 * in resource_ids (resource_type 'user'); `auth.*` entries are self-service,
 * resource_type 'auth' / 'login_code' / 'recovery_codes', with the account in
 * resource_ids and actor_id. Claim-token actions touch no user row and are
 * covered by the post-restore supersede; `user.session.revoke` is covered by
 * the session purge.
 */
export const ACCOUNT_CHANGE_AUDIT_ACTIONS = [
  'user.create',
  'user.update',
  'user.password_reset',
  'user.login_code_issue',
  'auth.password.change',
  'auth.identifier.change',
  'auth.recovery.redeem',
  'auth.recovery_codes.generate',
] as const;

/** Account columns copied from the frozen database on replay. */
export const ACCOUNT_AUTHORITY_COLUMNS = [
  'is_active',
  'role',
  'community_id',
  'password_hash',
  'password_algorithm',
  'password_salt',
  'password_params',
  'password_verifier',
  'email',
  'email_normalized',
  'username',
  'username_normalized',
  'display_name',
  'first_name',
  'last_name',
] as const;

export interface PostRestoreResult {
  sessionsDeleted: number;
  loginCodesSuperseded: number;
  claimTokensSuperseded: number;
  exportTokensDeleted: number;
  resetTokensCleared: number;
}

function statements(nowMs: number): Array<[keyof PostRestoreResult, string]> {
  const now = Math.trunc(nowMs);
  if (!Number.isFinite(now))
    throw new PostRestoreRefusal('post-restore: invalid time');
  return [
    ['sessionsDeleted', 'DELETE FROM sessions'],
    [
      'loginCodesSuperseded',
      `UPDATE login_codes SET superseded_at = ${now} WHERE used_at IS NULL AND superseded_at IS NULL`,
    ],
    [
      'claimTokensSuperseded',
      `UPDATE claim_tokens SET superseded_at = ${now} WHERE consumed_at IS NULL AND superseded_at IS NULL`,
    ],
    ['exportTokensDeleted', 'DELETE FROM export_tokens'],
    [
      'resetTokensCleared',
      'UPDATE users SET reset_password_token = NULL, reset_password_sent_at = NULL, remember_created_at = NULL WHERE reset_password_token IS NOT NULL OR reset_password_sent_at IS NOT NULL OR remember_created_at IS NOT NULL',
    ],
  ];
}

export function applyPostRestoreSqlite(
  db: Database.Database,
  nowMs: number = Date.now()
): PostRestoreResult {
  const result = {} as PostRestoreResult;
  db.transaction(() => {
    for (const [key, sql] of statements(nowMs))
      result[key] = db.prepare(sql).run().changes;
  })();
  return result;
}

/**
 * The five purge statements on PostgreSQL: the statements of `statements`, in
 * the same order, with the instant bound as a parameter ($1: the epoch
 * millisecond, an integer a double holds exactly, so an int8 column takes it
 * exactly) instead of written into the SQL text. The third element says
 * whether the statement takes it.
 */
const POSTGRES_PURGE: ReadonlyArray<
  readonly [keyof PostRestoreResult, string, boolean]
> = [
  ['sessionsDeleted', 'DELETE FROM sessions', false],
  [
    'loginCodesSuperseded',
    'UPDATE login_codes SET superseded_at = $1 WHERE used_at IS NULL AND superseded_at IS NULL',
    true,
  ],
  [
    'claimTokensSuperseded',
    'UPDATE claim_tokens SET superseded_at = $1 WHERE consumed_at IS NULL AND superseded_at IS NULL',
    true,
  ],
  ['exportTokensDeleted', 'DELETE FROM export_tokens', false],
  [
    'resetTokensCleared',
    'UPDATE users SET reset_password_token = NULL, reset_password_sent_at = NULL, remember_created_at = NULL WHERE reset_password_token IS NOT NULL OR reset_password_sent_at IS NOT NULL OR remember_created_at IS NOT NULL',
    false,
  ],
];

/**
 * The five purge statements on one PostgreSQL connection, inside whatever
 * transaction the caller holds: `applyPostRestorePostgres` commits them on
 * their own, and the replay ends its own transaction with them (the replay may
 * restore credential material: sessions, login codes and claim tokens are
 * purged again there).
 */
async function purgePostgres(
  client: postgres.Sql,
  nowMs: number
): Promise<PostRestoreResult> {
  const now = Math.trunc(nowMs);
  if (!Number.isFinite(now))
    throw new PostRestoreRefusal('post-restore: invalid time');
  const result = {} as PostRestoreResult;
  for (const [key, sql, withInstant] of POSTGRES_PURGE)
    result[key] = (await client.unsafe(sql, withInstant ? [now] : [])).count;
  return result;
}

export async function applyPostRestorePostgres(
  client: postgres.Sql,
  nowMs: number = Date.now()
): Promise<PostRestoreResult> {
  return client.begin((tx) => purgePostgres(tx, nowMs));
}

/**
 * A row id as the replay reports it: a number while it is exactly one (every
 * id the application can write), else the BigInt it was read as. A number
 * beyond 2^53 is never produced: it may stand for two different ids.
 */
export type ExactId = number | bigint;

export interface ReplayResult {
  /** Users whose authority/identity columns were copied onto the restored DB. */
  replayed: ExactId[];
  /** Users changed or created after the backup with no restored row: re-create them. */
  missing: ExactId[];
  /** Users deleted after the backup (restored row, none in the frozen DB): deactivated, review. */
  removed: ExactId[];
  /** Identifiers a restored account holds that a missing (post-backup) account also holds. */
  conflicts: Array<{ id: ExactId; column: string; heldBy: ExactId }>;
  /** 'verified': the restored backup is an ancestor of the frozen DB; 'skipped': --allow-unrelated-lineage. */
  lineage: 'verified' | 'skipped';
  /** Authority tables replaced from the frozen database: rows copied / skipped (they reference users with no restored row). */
  reconciled: Record<
    string,
    { copied: number; skipped: number; actorsNulled: number }
  >;
  /**
   * Communities whose enable/withdrawal flags were copied from the frozen
   * database, with the tombstone slug of one deprovisioned since the backup.
   */
  communitiesUpdated: ExactId[];
}

/** `id` for a report: a number when it is exactly one, never a rounded one. */
const reportId = (id: bigint): ExactId => {
  const asNumber = Number(id);
  return Number.isSafeInteger(asNumber) ? asNumber : id;
};

/** JSON for the operator: a BigInt id is printed as its exact decimal text. */
const json = (value: unknown) =>
  JSON.stringify(value, (_key, v) =>
    typeof v === 'bigint' ? v.toString() : v
  );

/** A row read with `exact`: its integers are BigInts. */
export type Row = Record<string, unknown>;

/**
 * Tables that grant authority and are replaced wholesale from the frozen
 * database (the frozen state is the newer one), with the columns that
 * reference users: a row naming a user that has no restored row is skipped
 * and counted. Credential tables (sessions, login_codes, claim_tokens,
 * export_tokens, users reset/remember tokens) are purged instead, never
 * reconciled. See docs/OPERATIONS-GOVERNANCE.md 6.5 for the full rule list.
 */
export const RECONCILED_TABLES: Array<{
  name: string;
  /** User references that must exist, else the row is skipped. */
  userColumns: string[];
  /** Nullable actor references set to NULL when the user has no restored row. */
  nullableUserColumns?: string[];
}> = [
  // A removed steward must not regain withdrawal/erasure authority.
  {
    name: 'community_stewards',
    userColumns: ['user_id'],
    nullableUserColumns: ['designated_by'],
  },
  // Withdrawal/erasure notices and their cancellation/completion state.
  {
    name: 'community_sovereignty_requests',
    userColumns: [],
    // A pending request must survive even when its initiator/canceller was
    // created after the backup: keep the request, drop the actor reference.
    nullableUserColumns: ['initiated_by', 'cancelled_by'],
  },
  // Archive custody holder and destruction state.
  {
    name: 'community_archive_custody',
    userColumns: [],
    nullableUserColumns: ['custodian_user_id'],
  },
  // Installation bootstrap (setup done, first administrator).
  {
    name: 'installation_bootstrap',
    userColumns: [],
    nullableUserColumns: ['admin_user_id'],
  },
  // Brute-force counters and blocks must not reset on restore.
  { name: 'auth_throttle', userColumns: [] },
];

/** Community flags that enable, hide or withdraw a community. */
export const COMMUNITY_AUTHORITY_COLUMNS = [
  'is_active',
  'deprovisioned_at',
  'public_stories',
  'beta',
] as const;

/** Audit columns the scheduled network-metadata scrub may null. */
const AUDIT_SCRUBBED = ['ip_address', 'user_agent'];

/**
 * A successful claim entry can never anchor the lineage: the claim history
 * replay below copies every one of them from the frozen database, with the
 * actor, or nulled and put back on a rerun, so each equals the frozen row by
 * construction. `REPLAYABLE_CLAIM_SQL` is the same test for SQL.
 */
const REPLAYABLE_CLAIM_SQL =
  "action IS 'claim_token.consume' AND outcome IS 'success'";

/**
 * A successful claim entry with no actor is not application history: the
 * application always records the claiming account. It is what the claim
 * history replay below writes when that account was created after the backup
 * and has no restored row, so the newest restored entry is compared without
 * `actor_id` when it is one.
 */
const isReplayedClaim = (row: Record<string, unknown>) =>
  row.action === 'claim_token.consume' &&
  row.outcome === 'success' &&
  row.actor_id === null;

const canon = (row: unknown, exclude: string[] = []): string =>
  JSON.stringify(
    Object.entries(row as Record<string, unknown>)
      .filter(([k]) => !exclude.includes(k))
      // JSON has no BigInt: an integer stays apart from text reading the same.
      .map(([k, v]) => [
        k,
        typeof v === 'bigint' ? ['integer', v.toString()] : v,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
  );

/**
 * A read whose integers come back as BigInt. Every row compared between the
 * two databases is read this way on both sides: as numbers, two 64-bit
 * integers one apart (2^53 and 2^53 + 1) are one value, so a differing
 * timestamp or id would compare equal.
 */
const exact = <BindParameters extends unknown[] | {}, Result>(
  statement: Database.Statement<BindParameters, Result>
) => statement.safeIntegers(true);

/**
 * The suffix of a tombstone slug `deprovisionCommunityAtomically` can write:
 * it takes the first free candidate, the bare `deprovisioned-<id>` or
 * `deprovisioned-<id>-<n>` with n = 2..100 (no `-1`, no leading zero).
 */
const TOMBSTONE_SLUG_SUFFIX = '(?:-(?:2|[3-9]|[1-9]\\d|100))?';

/**
 * Whether a `system.community.deprovision` entry names `id` alone, the way
 * the writer stores it (`'[<id>]'`): one id, in an array.
 */
function namesOnly(entry: { resource_ids: unknown }, id: bigint): boolean {
  if (typeof entry.resource_ids !== 'string') return false;
  let ids: unknown;
  try {
    ids = JSON.parse(entry.resource_ids);
  } catch {
    return false;
  }
  // JSON.parse returns a number, which reproduces the stored integer only
  // while it is a safe one: beyond 2^53 it may stand for either of two ids.
  return (
    Array.isArray(ids) &&
    ids.length === 1 &&
    Number.isSafeInteger(ids[0]) &&
    BigInt(ids[0]) === id
  );
}

/*
 * Pure decisions, shared by both dialects (issue #325): the exported
 * functions below take rows and return a decision, with no database, clock
 * or randomness, and they change no row. Each dialect's reads sit beside the
 * decision they feed, so the PostgreSQL replay can call the same function
 * with rows it read its own way. Rows arrive with their integers as BigInt
 * (a flag as 0n/1n on SQLite and as false/true on PostgreSQL); nothing here
 * assumes more than that.
 */

/**
 * A community's deprovision marks as a database hands them back: `id`,
 * `is_active` and `deprovisioned_at`.
 */
export type DeprovisionMarks = {
  id: unknown;
  is_active: unknown;
  deprovisioned_at: unknown;
};
/**
 * A successful system-level deprovision entry: its `resource_ids` as the JSON
 * text it was stored as, and `created_atMs`, its `created_at` as epoch
 * milliseconds.
 */
export type DeprovisionEntry = {
  resource_ids: unknown;
  created_atMs: unknown;
};

/**
 * Whether the frozen database holds a restored community deprovisioned since
 * the backup: the one change the application makes to a slug. Deprovisioning
 * an unclaimed empty community (admin.repository.ts,
 * deprovisionCommunityAtomically) deactivates the row, sets deprovisioned_at,
 * renames the slug to the first free `deprovisioned-<id>` or
 * `deprovisioned-<id>-<n>` (n = 2..100) and, in the same atomic unit and with
 * the same clock reading, writes a successful `system.community.deprovision`
 * system entry (community_id NULL) created at deprovisioned_at whose
 * resource_ids is exactly `[<id>]` (a refused attempt is audited as a failure
 * and changes nothing). Every mark must be there: without them a different
 * slug is a different community, and an entry that merely names the
 * community, or was recorded at another time, proves nothing.
 * `backupRow` is the restored community, `frozenRow` the frozen one; each
 * carries at least `id`, `slug` and `created_at`. `marks` is the frozen
 * community's marks (undefined when the frozen database has no such row);
 * `entries` are the frozen successful system-level entries. A pure decision,
 * shared by both dialects: the caller reads those rows.
 */
export function isDeprovisionedSinceBackup(
  backupRow: Row,
  frozenRow: Row,
  marks: DeprovisionMarks | undefined,
  entries: DeprovisionEntry[]
): boolean {
  // The community itself (id, created_at) must still be the same.
  const identity = (row: Row) =>
    canon({ id: row.id, created_at: row.created_at });
  if (identity(frozenRow) !== identity(backupRow)) return false;
  // Integers are read as BigInt and compared as such. As numbers, 2^53 and
  // 2^53 + 1 are one value: an entry recorded at another time would pass for
  // one recorded at deprovisioned_at.
  if (
    !marks ||
    typeof marks.id !== 'bigint' ||
    !inactive(marks.is_active) ||
    typeof marks.deprovisioned_at !== 'bigint' ||
    typeof frozenRow.slug !== 'string' ||
    !new RegExp(`^deprovisioned-${marks.id}${TOMBSTONE_SLUG_SUFFIX}$`).test(
      frozenRow.slug
    )
  )
    return false;
  const id = marks.id;
  const deprovisionedAt = marks.deprovisioned_at;
  // Only an integer equal to deprovisioned_at matches: NULL, text or a real
  // is never a BigInt.
  return entries.some(
    (entry) => entry.created_atMs === deprovisionedAt && namesOnly(entry, id)
  );
}

/** `is_active` of a withdrawn row as each dialect reads it: 0n on SQLite, false on PostgreSQL. */
const inactive = (value: unknown) => value === 0n || value === false;

/** SQLite reads for isDeprovisionedSinceBackup. */

/** A deprovisioned community's marks: its `id`, `is_active` and `deprovisioned_at`. */
const deprovisionMarks = (frozen: Database.Database, id: bigint) =>
  exact(
    frozen.prepare(
      'SELECT id, is_active, deprovisioned_at FROM communities WHERE id = ?'
    )
  ).get(id) as DeprovisionMarks | undefined;

/** The successful system-level deprovision entries of a SQLite database. */
const deprovisionEntries = (frozen: Database.Database) =>
  (
    exact(
      frozen.prepare(
        "SELECT resource_ids, created_at FROM audit_entries WHERE community_id IS NULL AND action = 'system.community.deprovision' AND resource_type = 'system' AND outcome = 'success'"
      )
    ).all() as Array<{ resource_ids: unknown; created_at: unknown }>
  ).map((entry) => ({
    resource_ids: entry.resource_ids,
    created_atMs: entry.created_at,
  }));

/** Whether `frozen` holds the restored community `backupRow` deprovisioned since the backup. */
const deprovisionedSinceBackup = (
  frozen: Database.Database,
  backupRow: Record<string, unknown>,
  frozenRow: Record<string, unknown>
) =>
  isDeprovisionedSinceBackup(
    backupRow,
    frozenRow,
    deprovisionMarks(frozen, frozenRow.id as bigint),
    deprovisionEntries(frozen)
  );

/**
 * The rows the lineage check compares, each read from its database before
 * any decision is taken. `restored` is a row of the restored database,
 * `frozen` the frozen row with the same id (undefined when there is none).
 * The tombstone exception (isDeprovisionedSinceBackup) is evaluated for a
 * community whose frozen row differs and for no other, so `marks` is read
 * for those communities alone (differingCommunities), and `deprovisions`
 * only when there is one: the SQLite replay reads them at that point alone.
 */
export interface LineageEvidence {
  /** The restored database's newest audit entry, every column. */
  newestAudit?: { restored: Row; frozen?: Row };
  /** The restored newest audit entry that is not a successful claim. */
  anchor?: { restored: Row; frozen?: Row };
  /** The restored newest user (id, created_at). */
  newestUser?: { restored: Row; frozen?: Row };
  /** Every restored community (id, slug, created_at), its frozen row and that row's deprovision marks. */
  communities: Array<{
    restored: Row;
    frozen?: Row;
    marks?: DeprovisionMarks;
  }>;
  /** The frozen successful system-level deprovision entries, `created_at` as epoch milliseconds. */
  deprovisions: DeprovisionEntry[];
}

/** Whether a restored community's (id, slug, created_at) is not the frozen one's. */
const communityDiffers = (c: { restored: Row; frozen?: Row }) =>
  !c.frozen || canon(c.frozen) !== canon(c.restored);

/**
 * The communities the tombstone exception is evaluated for: those with a
 * frozen row that is not the restored one. A dialect reads their marks, and
 * the deprovision entries if there is one, and nothing otherwise.
 */
const differingCommunities = (communities: LineageEvidence['communities']) =>
  communities.filter((c) => c.frozen !== undefined && communityDiffers(c));

/**
 * Lineage check (fail closed, before any write): the restored backup must be
 * an ancestor of the frozen database. Matching on id/created_at alone is not
 * enough: a frozen database of a different lineage (for example Rails-derived,
 * keeping source ids and created_at) can reuse the same tuples. Requires:
 * the restored database's newest audit row to exist identically (all columns)
 * in the frozen one; its newest audit row that is not a successful claim
 * (there must be one) to exist there as well, because the claim history
 * replay copies or actor-restores those and they match by construction; its
 * newest user (id, created_at) to exist there; and every restored community
 * (id, slug, created_at) to exist there, unless only its slug changed to the
 * tombstone of a deprovision the frozen database audits at its
 * deprovisioned_at (isDeprovisionedSinceBackup). A restored database with no
 * audit rows, or none but successful claims, cannot be anchored. On a rerun
 * the newest entry can be the claim entry an earlier replay copied with its
 * actor dropped: that entry is compared without `actor_id`.
 * A refusal is one of two kinds. Unanchored (nothing to rest on, and nothing
 * mismatched): the operator may verify the lineage by hand and rerun with
 * --allow-unrelated-lineage, the only refusal for which it is named. A
 * mismatch (a compared entry, user or community is absent or differs): that
 * override does not apply and must never bypass it, so it is not named.
 * A pure decision, shared by both dialects: it classifies the evidence,
 * throws nothing, and each dialect builds the two refusals from the result.
 */
export function classifyLineage(evidence: LineageEvidence): {
  unanchored: string[];
  mismatched: string[];
} {
  // Two kinds of refusal, with opposite guidance. `unanchored`: the restored
  // database holds nothing the check can rest on (the override's only use,
  // after the operator verifies the lineage by hand). `mismatched`: something
  // the check could compare differs, which the override must never bypass.
  const unanchored: string[] = [];
  const mismatched: string[] = [];
  // The only permitted mutation of an audit entry is the scheduled scrub of
  // ip_address/user_agent (scrubExpiredAuditNetworkMetadata in
  // audit-entry.repository.ts), so compare the immutable columns only.
  const differs = (pair: { restored: Row; frozen?: Row }, exclude: string[]) =>
    !pair.frozen ||
    canon(pair.frozen, exclude) !== canon(pair.restored, exclude);
  const { newestAudit, anchor } = evidence;
  if (!newestAudit) {
    // Nothing anchors the lineage: users and communities alone can collide
    // across lineages, so refuse unless the operator overrides.
    unanchored.push(
      'restored database has no audit entries, so lineage cannot be anchored'
    );
  } else {
    if (
      differs(
        newestAudit,
        isReplayedClaim(newestAudit.restored)
          ? [...AUDIT_SCRUBBED, 'actor_id']
          : AUDIT_SCRUBBED
      )
    )
      mismatched.push(
        `newest restored audit entry ${newestAudit.restored.id} is absent or different in the frozen database`
      );
    // The lineage rests on the newest entry no replay can write or alter:
    // not a successful claim, whether or not an earlier replay copied it.
    if (!anchor)
      unanchored.push(
        'restored database has no audit entries besides successful claim entries, so lineage cannot be anchored'
      );
    else if (
      String(anchor.restored.id) !== String(newestAudit.restored.id) &&
      differs(anchor, AUDIT_SCRUBBED)
    )
      mismatched.push(
        `restored audit entry ${anchor.restored.id} (the newest one no replay wrote) is absent or different in the frozen database`
      );
  }
  if (evidence.newestUser && differs(evidence.newestUser, []))
    mismatched.push(
      `newest restored user ${evidence.newestUser.restored.id} (id, created_at) differs in the frozen database`
    );
  for (const c of evidence.communities) {
    // A different slug is accepted for one recorded lifecycle change only.
    if (
      !c.frozen ||
      (communityDiffers(c) &&
        !isDeprovisionedSinceBackup(
          c.restored,
          c.frozen,
          c.marks,
          evidence.deprovisions
        ))
    )
      mismatched.push(
        `community ${c.restored.id} (id, slug, created_at) differs in the frozen database`
      );
  }
  return { unanchored, mismatched };
}

/** SQLite reads for classifyLineage, then its two refusals. */
function checkLineage(
  frozen: Database.Database,
  restored: Database.Database
): 'verified' {
  const newestAudit = exact(
    restored.prepare('SELECT * FROM audit_entries ORDER BY id DESC LIMIT 1')
  ).get() as Row | undefined;
  const newestAuditPair = newestAudit && {
    restored: newestAudit,
    frozen: exact(
      frozen.prepare('SELECT * FROM audit_entries WHERE id = ?')
    ).get(newestAudit.id) as Row | undefined,
  };
  // The lineage rests on the newest entry no replay can write or alter:
  // not a successful claim, whether or not an earlier replay copied it.
  const anchor = newestAudit
    ? (exact(
        restored.prepare(
          `SELECT * FROM audit_entries WHERE NOT (${REPLAYABLE_CLAIM_SQL}) ORDER BY id DESC LIMIT 1`
        )
      ).get() as Row | undefined)
    : undefined;
  const anchorPair = anchor && {
    restored: anchor,
    frozen: exact(
      frozen.prepare('SELECT * FROM audit_entries WHERE id = ?')
    ).get(anchor.id) as Row | undefined,
  };
  const newestUser = exact(
    restored.prepare(
      'SELECT id, created_at FROM users ORDER BY created_at DESC, id DESC LIMIT 1'
    )
  ).get() as Row | undefined;
  const newestUserPair = newestUser && {
    restored: newestUser,
    frozen: exact(
      frozen.prepare('SELECT id, created_at FROM users WHERE id = ?')
    ).get(newestUser.id) as Row | undefined,
  };
  const frozenCommunity = exact(
    frozen.prepare('SELECT id, slug, created_at FROM communities WHERE id = ?')
  );
  const communities: LineageEvidence['communities'] = (
    exact(
      restored.prepare('SELECT id, slug, created_at FROM communities')
    ).all() as Row[]
  ).map((c) => ({
    restored: c,
    frozen: frozenCommunity.get(c.id) as Row | undefined,
  }));
  // A different slug is accepted for one recorded lifecycle change only: the
  // marks and entries that change is judged by are read when a community
  // differs, and at no other time.
  const differing = differingCommunities(communities);
  for (const c of differing)
    c.marks = deprovisionMarks(frozen, c.restored.id as bigint);
  const { unanchored, mismatched } = classifyLineage({
    newestAudit: newestAuditPair,
    anchor: anchorPair,
    newestUser: newestUserPair,
    communities,
    deprovisions: differing.length > 0 ? deprovisionEntries(frozen) : [],
  });
  // A mismatch is never made safe by an unanchored database beside it: the
  // override skips the whole check, so it is named only when nothing did.
  return lineageRefusal(unanchored, mismatched);
}

/**
 * The two lineage refusals of classifyLineage's result, thrown by the SQLite
 * check and by the PostgreSQL one alike, so both dialects refuse in the same
 * words. A mismatch is never made safe by an unanchored database beside it:
 * the override skips the whole check, so it is named only when nothing did.
 */
function lineageRefusal(
  unanchored: string[],
  mismatched: string[]
): 'verified' {
  if (mismatched.length > 0)
    throw new PostRestoreRefusal(
      `post-restore: the frozen database is not a descendant of the restored backup (unrelated lineage): ${[...unanchored, ...mismatched].join('; ')}. No account rows were changed. This is a lineage/audit mismatch: it must not be bypassed. The unrelated-lineage override does not apply here and does not resolve it (docs/OPERATIONS-GOVERNANCE.md 6.5). Identify which before going further.`
    );
  if (unanchored.length > 0)
    throw new PostRestoreRefusal(
      `post-restore: the lineage of the restored backup cannot be anchored: ${unanchored.join('; ')}. No account rows were changed. The frozen database may or may not descend from it: verify by hand that it does (docs/OPERATIONS-GOVERNANCE.md 6.5), then rerun with --allow-unrelated-lineage, which skips the lineage check and is dangerous.`
    );
  return 'verified';
}

/**
 * The audit id a replay starts after: a non-negative integer that fits 64
 * bits, a BigInt beyond 2^53. A number past 2^53 may stand for either of two
 * audit ids, so it is refused rather than replayed from another id. A pure
 * decision: it reads nothing, so a replay refuses before it reads anything.
 */
export function checkAfterAuditId(afterAuditId: number | bigint): void {
  if (
    !(typeof afterAuditId === 'bigint'
      ? afterAuditId >= 0n && afterAuditId < 2n ** 63n
      : Number.isSafeInteger(afterAuditId) && afterAuditId >= 0)
  )
    throw new PostRestoreRefusal(
      'post-restore: the audit id to replay after must be a non-negative integer that fits 64 bits, a BigInt beyond 2^53; no account rows were changed.'
    );
}

/**
 * A successful account-change audit entry of the frozen database, its
 * `resource_ids` as the JSON text it was stored as.
 */
export interface AccountChangeEntry {
  id: bigint;
  action: string;
  actor_id: bigint | null;
  resource_ids: string | null;
}

/**
 * The accounts a replay touches, a pure decision on rows both dialects read
 * alike (integers as BigInt): every user a successful
 * ACCOUNT_CHANGE_AUDIT_ACTIONS entry names, and every user whose account row
 * differs between the two databases. `ambiguous` names the ids that stand
 * for different accounts in the two databases; the caller refuses them.
 * Throws for an entry that names an unsafe resource id.
 */
export function selectAccounts(
  frozenRows: Row[],
  restoredRows: Row[],
  entries: AccountChangeEntry[]
): { userIds: Set<bigint>; ambiguous: bigint[] } {
  const userIds = new Set<bigint>();
  for (const entry of entries) {
    const parsed: unknown = entry.resource_ids
      ? JSON.parse(entry.resource_ids)
      : [];
    const ids: bigint[] = [];
    for (const id of Array.isArray(parsed) ? parsed : [parsed]) {
      // The application records a resource id only as a safe integer (it
      // refuses its own entry otherwise: validateResourceIds). A larger one
      // is not a value a number can hold: JSON.parse may have rounded it to
      // the other of two ids, so the entry is refused, never guessed.
      const asNumber = Number(id as number);
      if (!Number.isInteger(asNumber)) continue;
      if (!Number.isSafeInteger(asNumber))
        // The refusal names the entry by id and action alone: its
        // resource_ids is a value the database holds.
        throw new PostRestoreRefusal(
          `post-restore: audit entry ${entry.id} (${entry.action}) names a resource id that is not a safe integer, so the account it names cannot be read exactly; no account rows were changed.`
        );
      ids.push(BigInt(asNumber));
    }
    if (ids.length === 0 && entry.action.startsWith('auth.') && entry.actor_id)
      ids.push(entry.actor_id);
    for (const id of ids) userIds.add(id);
  }
  const idOf = (row: Row) => row.id as bigint;
  const frozenById = new Map(frozenRows.map((r) => [idOf(r), r]));
  const restoredById = new Map(restoredRows.map((r) => [idOf(r), r]));
  // Fail closed on a reused id: an earlier restore can roll the sequence back,
  // so the same id may name different people in the two databases. Match on
  // id plus the immutable identity (created_at, community_id).
  const ambiguous = frozenRows
    .filter((fr) => {
      const rr = restoredById.get(idOf(fr));
      return (
        rr !== undefined &&
        (!Object.is(fr.created_at, rr.created_at) ||
          !Object.is(fr.community_id, rr.community_id))
      );
    })
    .map(idOf);
  for (const fr of frozenRows) {
    const rr = restoredById.get(idOf(fr));
    if (!rr)
      userIds.add(idOf(fr)); // created after the backup: reported missing
    else if (ACCOUNT_AUTHORITY_COLUMNS.some((c) => !Object.is(fr[c], rr[c])))
      userIds.add(idOf(fr));
  }
  return { userIds, ambiguous };
}

/** A reference that names a row that is not there. NULL, and a column the table does not have, name none. */
const danglingReference = (value: unknown, ids: Set<bigint>) =>
  value !== null && value !== undefined && !ids.has(value as bigint);

/** 'skip' the row, else keep it with these columns set to NULL. */
export type RowAction = 'skip' | { nullColumns: string[] };

/**
 * What the authority sweep does with one frozen row of a RECONCILED_TABLES
 * table: a row naming a user or a community with no restored row (created
 * after the backup) is skipped; a nullable actor reference to such a user is
 * set to NULL so the request, custody or bootstrap state survives.
 */
export function authorityRowAction(
  spec: (typeof RECONCILED_TABLES)[number],
  row: Row,
  userIds: Set<bigint>,
  communityIds: Set<bigint>
): RowAction {
  if (
    spec.userColumns.some((c) => danglingReference(row[c], userIds)) ||
    danglingReference(row.community_id, communityIds)
  )
    return 'skip';
  return {
    nullColumns: (spec.nullableUserColumns ?? []).filter((c) =>
      danglingReference(row[c], userIds)
    ),
  };
}

/**
 * What the claim history replay does with one frozen consumed or superseded
 * claim token: 'skip' the token of a community with no restored row, else
 * keep it and set these actor references (issued_by, consumed_by) to NULL,
 * each naming an account with no restored row.
 */
export function claimTokenAction(
  row: Row,
  userIds: Set<bigint>,
  communityIds: Set<bigint>
): RowAction {
  if (!communityIds.has(row.community_id as bigint)) return 'skip';
  return {
    nullColumns: ['issued_by', 'consumed_by'].filter(
      (c) => row[c] !== null && !userIds.has(row[c] as bigint)
    ),
  };
}

export type ClaimAuditAction =
  'keep' | 'restoreActor' | 'skip' | { nullActor: boolean };

/**
 * What the claim history replay does with one frozen successful claim entry,
 * given the restored entry with the same id when there is one (`restoredCopy`).
 * 'keep': the restored database already holds it and nothing is put back.
 * 'restoreActor': it is the copy an earlier replay made without its actor,
 * identical otherwise, and the account now has a restored row: the actor is
 * put back. 'skip': the community has no restored row. Else the entry is
 * copied, with `nullActor` when the claiming account has no restored row.
 *
 * An occupied id is kept whatever the restored entry is. On SQLite that is
 * the behavior (an altered older copy is left as it is, its actor not put
 * back); on PostgreSQL the replay refuses such an id first, unless the
 * restored entry is the same one (isSameClaimEntry).
 */
export function claimAuditAction(
  frozenRow: Row,
  restoredCopy: Row | undefined,
  userIds: Set<bigint>,
  communityIds: Set<bigint>
): ClaimAuditAction {
  if (restoredCopy) {
    const keep = [...AUDIT_SCRUBBED, 'actor_id'];
    return restoredCopy.actor_id === null &&
      canon(restoredCopy, keep) === canon(frozenRow, keep) &&
      frozenRow.actor_id !== null &&
      userIds.has(frozenRow.actor_id as bigint)
      ? 'restoreActor'
      : 'keep';
  }
  if (!communityIds.has(frozenRow.community_id as bigint)) return 'skip';
  return {
    nullActor:
      frozenRow.actor_id !== null && !userIds.has(frozenRow.actor_id as bigint),
  };
}

/**
 * Whether a restored audit entry that occupies the id of a frozen successful
 * claim entry is that same entry: equal on every column but the scrubbed
 * network metadata, and carrying its own actor or no actor (the copy an
 * earlier replay made without one). The PostgreSQL replay refuses any other
 * occupied id before claimAuditAction sees it: it is evidence of another
 * event, which is neither counted as the claim nor touched. A pure decision.
 */
const isSameClaimEntry = (frozenRow: Row, restoredCopy: Row): boolean => {
  const keep = [...AUDIT_SCRUBBED, 'actor_id'];
  return (
    canon(restoredCopy, keep) === canon(frozenRow, keep) &&
    (restoredCopy.actor_id === null ||
      restoredCopy.actor_id === frozenRow.actor_id)
  );
};

/**
 * Whether a restored community takes the frozen flags: one differs, or the
 * community is a tombstone whose slug is copied too.
 */
export function communityNeedsUpdate(
  frozenRow: Row,
  restoredRow: Row,
  isTombstone: boolean
): boolean {
  return (
    isTombstone ||
    COMMUNITY_AUTHORITY_COLUMNS.some(
      (c) => !Object.is(frozenRow[c], restoredRow[c])
    )
  );
}

/**
 * Replay account changes recorded after the backup: for every user named by a
 * successful ACCOUNT_CHANGE_AUDIT_ACTIONS entry newer than `afterAuditId` in
 * the frozen pre-restore database (selected by action only, the user resolved
 * per writer: resource_ids, else actor_id), copy the columns onto the
 * restored row. Users with no restored row (created after the backup) are
 * returned and printed; re-create them from the frozen database by hand, then
 * rerun: the claim-history references that were nulled for them are restored.
 * A rerun also copies the claim evidence skipped for a community that has
 * been re-created since.
 */
export function replayAccountChanges(
  frozen: Database.Database,
  restored: Database.Database,
  /** Entries with a greater audit id are read; a BigInt carries one past 2^53. */
  afterAuditId: number | bigint,
  options: { tempSource?: () => string; allowUnrelatedLineage?: boolean } = {}
): ReplayResult {
  // A number past 2^53 may stand for either of two audit ids: refused here,
  // before anything is read, rather than replayed from another id.
  checkAfterAuditId(afterAuditId);
  const lineage = options.allowUnrelatedLineage
    ? 'skipped'
    : checkLineage(frozen, restored);
  const placeholders = ACCOUNT_CHANGE_AUDIT_ACTIONS.map(() => '?').join(',');
  const entries = exact(
    frozen.prepare(
      `SELECT id, action, actor_id, resource_ids FROM audit_entries WHERE id > ? AND outcome = 'success' AND action IN (${placeholders})`
    )
  ).all(afterAuditId, ...ACCOUNT_CHANGE_AUDIT_ACTIONS) as AccountChangeEntry[];
  // The audit log is only an extra signal: password changes and user updates
  // commit before their audit write, and audit failures are swallowed
  // (hono-auth.service.ts auditAuthEvent, user-management.service.ts audit),
  // so an unaudited change would never be replayed. Compare the frozen and
  // restored account rows directly, on every security-relevant column.
  // Every id below is the BigInt `exact` reads it as, in lookups and in bound
  // parameters alike: as numbers, 2^53 and 2^53 + 1 are one value, and two
  // rows one id apart would share a key (a change to one skipped or applied to
  // the other). Only reports narrow an id back to a number, when exact.
  const cols0 = ACCOUNT_AUTHORITY_COLUMNS.join(', ');
  const selectAll = `SELECT id, created_at, ${cols0} FROM users`;
  const frozenRows = exact(frozen.prepare(selectAll)).all() as Array<Row>;
  const idOf = (row: Row) => row.id as bigint;
  const frozenById = new Map(frozenRows.map((r) => [idOf(r), r]));
  const restoredRows = exact(restored.prepare(selectAll)).all() as Array<Row>;
  const restoredById = new Map(restoredRows.map((r) => [idOf(r), r]));
  // Fail closed on a reused id: an earlier restore can roll the sequence back,
  // so the same id may name different people in the two databases. Match on id
  // plus the immutable identity (created_at, community_id) and abort before
  // changing anything.
  const { userIds, ambiguous } = selectAccounts(
    frozenRows,
    restoredRows,
    entries
  );
  refuseAmbiguous(ambiguous);
  const assign = ACCOUNT_AUTHORITY_COLUMNS.map((c) => `${c} = @${c}`).join(
    ', '
  );
  const update = restored.prepare(`UPDATE users SET ${assign} WHERE id = @id`);
  const result: ReplayResult = {
    replayed: [],
    missing: [],
    removed: [],
    conflicts: [],
    lineage,
    reconciled: {},
    communitiesUpdated: [],
  };
  // Unique identifiers (email/username and their normalized forms) can be
  // swapped between users after the backup, or still held by an account that
  // was deleted afterwards; applying finals one user at a time would hit a
  // unique conflict mid-replay. In ONE transaction: reserve every final value,
  // deactivate deleted-after-backup accounts and release their identifiers
  // (tombstone values), stage every affected user onto temporaries, then apply
  // finals. Tombstones and temporaries are protected by an explicit
  // disjointness check, not by their shape (usernames may contain spaces):
  // each candidate carries a random token and must equal no stored identifier,
  // no final value to be applied and no other generated value; a collision
  // regenerates it. Any remaining unique conflict aborts and rolls back all.
  const nextToken = options.tempSource ?? randomUUID;
  const stage = restored.prepare(
    'UPDATE users SET username = @t, username_normalized = @t, email = @e, email_normalized = @e WHERE id = @id'
  );
  const tombstone = restored.prepare(
    'UPDATE users SET is_active = 0, username = @t, username_normalized = @t, email = @e, email_normalized = @e WHERE id = @id'
  );
  const exists = restored.prepare('SELECT 1 FROM users WHERE id = ?');
  const taken = restored.prepare(
    'SELECT 1 FROM users WHERE username = @t OR username_normalized = @t OR email = @e OR email_normalized = @e LIMIT 1'
  );
  const holder = exact(
    restored.prepare(
      'SELECT id FROM users WHERE username = @v OR username_normalized = @v OR email = @v OR email_normalized = @v LIMIT 1'
    )
  );
  const missing: bigint[] = [];
  restored.transaction(() => {
    const rows: Array<{ id: bigint; row: Row }> = [];
    const reserved = new Set<string>(); // final values and generated values
    for (const id of userIds) {
      const row = frozenById.get(id);
      if (!row) continue;
      if (!exists.get(id)) {
        missing.push(id);
        continue;
      }
      rows.push({ id, row });
      for (const c of [
        'username',
        'username_normalized',
        'email',
        'email_normalized',
      ])
        if (typeof row[c] === 'string') reserved.add(row[c] as string);
    }
    const generate = (prefix: string, id: bigint) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const t = `${prefix} ${nextToken()} ${id}`;
        const e = `${t}@replay.invalid`;
        if (reserved.has(t) || reserved.has(e) || taken.get({ t, e })) continue;
        reserved.add(t);
        reserved.add(e);
        return { t, e };
      }
      throw new PostRestoreRefusal(
        'post-restore: no collision-free temporary found'
      );
    };
    // Deleted after the backup: deactivate and release the identifiers.
    for (const id of restoredById.keys())
      if (!frozenById.has(id)) {
        tombstone.run({ id, ...generate('restore-removed', id) });
        result.removed.push(reportId(id));
      }
    for (const { id } of rows) stage.run({ id, ...generate('replay tmp', id) });
    for (const { id, row } of rows) {
      update.run({ ...row, id });
      result.replayed.push(reportId(id));
    }
    // Authority tables, replaced from the frozen database after the account
    // replay (same transaction, lineage already proven).
    const userIdsNow = new Set(
      (exact(restored.prepare('SELECT id FROM users')).all() as Array<Row>).map(
        idOf
      )
    );
    const hasTable = (db: Database.Database, name: string) =>
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
        )
        .get(name) !== undefined;
    const columnsOf = (db: Database.Database, name: string) =>
      (
        db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
    const communityIdsNow = new Set(
      (
        exact(
          restored.prepare('SELECT id FROM communities')
        ).all() as Array<Row>
      ).map(idOf)
    );
    for (const spec of RECONCILED_TABLES) {
      if (!hasTable(frozen, spec.name) || !hasTable(restored, spec.name))
        continue;
      const shared = columnsOf(frozen, spec.name).filter((c) =>
        columnsOf(restored, spec.name).includes(c)
      );
      const rowsF = exact(
        frozen.prepare(`SELECT ${shared.join(', ')} FROM ${spec.name}`)
      ).all() as Array<Row>;
      restored.prepare(`DELETE FROM ${spec.name}`).run();
      const insert = restored.prepare(
        `INSERT INTO ${spec.name} (${shared.join(', ')}) VALUES (${shared.map((c) => '@' + c).join(', ')})`
      );
      const tally = { copied: 0, skipped: 0, actorsNulled: 0 };
      for (const r of rowsF) {
        // Skip (and count) rows naming a user or a community that has no
        // restored row (created after the backup): inserting them would fail
        // the foreign key and roll back the whole replay.
        const action = authorityRowAction(spec, r, userIdsNow, communityIdsNow);
        if (action === 'skip') tally.skipped++;
        else {
          for (const c of action.nullColumns) {
            r[c] = null;
            tally.actorsNulled++;
          }
          insert.run(r);
          tally.copied++;
        }
      }
      result.reconciled[spec.name] = tally;
    }
    // Claim history: bootstrap.repository.ts (communityUnclaimedAndEmptySql)
    // treats a consumed claim token or a successful claim audit entry as proof
    // a community was claimed. Copy the frozen consumed/superseded tokens and
    // the successful-claim audit evidence for restored communities, or a
    // community claimed after the backup becomes claimable again. A reference
    // to an account with no restored row is nulled and counted, and evidence
    // for a community with no restored row is skipped and counted; once the
    // operator re-creates them, a rerun copies what it skipped and puts the
    // nulled references back.
    if (
      hasTable(frozen, 'claim_tokens') &&
      hasTable(restored, 'claim_tokens')
    ) {
      const tokenCols = [
        'id',
        'community_id',
        'token_hash',
        'issued_by',
        'created_at',
        'expires_at',
        'consumed_at',
        'consumed_by',
        'superseded_at',
      ];
      const upsertToken = restored.prepare(
        `INSERT INTO claim_tokens (${tokenCols.join(', ')}) VALUES (${tokenCols.map((c) => '@' + c).join(', ')})
         ON CONFLICT(id) DO UPDATE SET issued_by = excluded.issued_by, consumed_at = excluded.consumed_at, consumed_by = excluded.consumed_by, superseded_at = excluded.superseded_at`
      );
      const tally = { copied: 0, skipped: 0, actorsNulled: 0 };
      for (const r of exact(
        frozen.prepare(
          `SELECT ${tokenCols.join(', ')} FROM claim_tokens WHERE consumed_at IS NOT NULL OR superseded_at IS NOT NULL`
        )
      ).all() as Array<Row>) {
        const action = claimTokenAction(r, userIdsNow, communityIdsNow);
        if (action === 'skip') {
          tally.skipped++;
          continue;
        }
        for (const c of action.nullColumns) {
          r[c] = null;
          tally.actorsNulled++;
        }
        upsertToken.run(r);
        tally.copied++;
      }
      result.reconciled.claim_tokens = tally;
    }
    if (hasTable(frozen, 'audit_entries')) {
      const auditCols = columnsOf(restored, 'audit_entries').filter((c) =>
        columnsOf(frozen, 'audit_entries').includes(c)
      );
      const putAudit = restored.prepare(
        `INSERT INTO audit_entries (${auditCols.join(', ')}) VALUES (${auditCols.map((c) => '@' + c).join(', ')})`
      );
      const restoredEntry = exact(
        restored.prepare(
          `SELECT ${auditCols.join(', ')} FROM audit_entries WHERE id = ?`
        )
      );
      const setActor = restored.prepare(
        'UPDATE audit_entries SET actor_id = ? WHERE id = ?'
      );
      const tally = { copied: 0, skipped: 0, actorsNulled: 0 };
      // Every successful claim entry, not only those past the restored
      // maximum: on a rerun the entries an earlier replay copied, and those it
      // skipped because the community had no restored row yet, sit at or below
      // that maximum.
      for (const r of exact(
        frozen.prepare(
          `SELECT ${auditCols.join(', ')} FROM audit_entries WHERE action = 'claim_token.consume' AND outcome = 'success'`
        )
      ).all() as Array<Row>) {
        const earlier = restoredEntry.get(r.id) as Row | undefined;
        const action = claimAuditAction(
          r,
          earlier,
          userIdsNow,
          communityIdsNow
        );
        if (action === 'keep') continue;
        if (action === 'restoreActor') {
          // The copy an earlier replay made without its actor, identical
          // otherwise, now that the account has a restored row again.
          setActor.run(r.actor_id, r.id);
          tally.copied++;
          continue;
        }
        if (action === 'skip') {
          tally.skipped++;
          continue;
        }
        // The claiming account was created after the backup: keep the claim
        // evidence, drop the actor reference.
        if (action.nullActor) {
          r.actor_id = null;
          tally.actorsNulled++;
        }
        putAudit.run(r);
        tally.copied++;
      }
      result.reconciled.claim_audit = tally;
    }
    // Community enable/withdrawal flags, and the tombstone slug of a community
    // deprovisioned since the backup (deprovisionedSinceBackup). The
    // deprovision frees the old slug: a community created since can hold it in
    // the frozen database alone, and the operator re-creates that community
    // after this replay, against the unique slug index.
    const cc = COMMUNITY_AUTHORITY_COLUMNS.join(', ');
    const communityRow = `SELECT id, slug, created_at, ${cc} FROM communities`;
    const setC = restored.prepare(
      `UPDATE communities SET ${[...COMMUNITY_AUTHORITY_COLUMNS, 'slug'].map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`
    );
    const restoredCommunities = new Map(
      (exact(restored.prepare(communityRow)).all() as Array<Row>).map(
        (r) => [idOf(r), r] as const
      )
    );
    const frozenCommunities = exact(
      frozen.prepare(communityRow)
    ).all() as Array<Row>;
    const tombstones = new Map<bigint, string>(); // community id -> slug to copy
    for (const fc of frozenCommunities) {
      const rc = restoredCommunities.get(idOf(fc));
      if (
        rc &&
        typeof fc.slug === 'string' &&
        fc.slug !== rc.slug &&
        deprovisionedSinceBackup(frozen, rc, fc)
      )
        tombstones.set(idOf(fc), fc.slug);
    }
    // Two passes. A restored community can still hold the tombstone slug
    // another one is about to receive: one named like that tombstone, itself
    // deprovisioned since (the writer takes the first free candidate, so that
    // slug was freed first). Each such holder moves to a temporary slug before
    // any final one is applied. A holder that keeps its slug would be two
    // communities of the frozen database on one slug, which its unique index
    // forbids: refused, like every other conflict, before anything is kept.
    const holderOf = new Map<string, bigint>(); // restored slug -> community id
    for (const [id, rc] of restoredCommunities)
      if (typeof rc.slug === 'string') holderOf.set(rc.slug, id);
    const slugTaken = restored.prepare(
      'SELECT 1 FROM communities WHERE slug = ? LIMIT 1'
    );
    const stageSlug = restored.prepare(
      'UPDATE communities SET slug = @t WHERE id = @id'
    );
    const finalSlugs = new Set(tombstones.values());
    const temporarySlug = (id: bigint) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const t = `restore-slug ${nextToken()} ${id}`;
        if (!finalSlugs.has(t) && !slugTaken.get(t)) return t;
      }
      throw new PostRestoreRefusal(
        'post-restore: no collision-free temporary found'
      );
    };
    for (const [id, slug] of tombstones) {
      const holder = holderOf.get(slug);
      if (holder === undefined) continue;
      if (!tombstones.has(holder))
        throw new PostRestoreRefusal(
          `post-restore: the tombstone slug ${slug} of community ${id} is held by community ${holder} in the restored database; no rows were changed.`
        );
      stageSlug.run({ id: holder, t: temporarySlug(holder) });
    }
    for (const fc of frozenCommunities) {
      const id = idOf(fc);
      const rc = restoredCommunities.get(id);
      if (!rc) continue;
      const tombstone = tombstones.get(id);
      if (!communityNeedsUpdate(fc, rc, tombstone !== undefined)) continue;
      setC.run({ ...fc, slug: tombstone ?? rc.slug });
      result.communitiesUpdated.push(reportId(id));
    }
    // Accounts created after the backup cannot be re-created here; report any
    // identifier a restored account still holds so the re-creation will not fail.
    for (const id of missing) {
      const row = frozenById.get(id)!;
      for (const c of [
        'username',
        'username_normalized',
        'email',
        'email_normalized',
      ]) {
        const v = row[c];
        const held =
          typeof v === 'string'
            ? (holder.get({ v }) as Row | undefined)
            : undefined;
        if (held)
          result.conflicts.push({
            id: reportId(id),
            column: c,
            heldBy: reportId(idOf(held)),
          });
      }
    }
    result.missing = missing.map(reportId);
  })();
  reportReplay(result);
  return result;
}

/** The refusal of selectAccounts' `ambiguous`: an id that names a different account in each database. */
function refuseAmbiguous(ambiguous: bigint[]): void {
  if (ambiguous.length > 0)
    throw new PostRestoreRefusal(
      `post-restore: user ids ${ambiguous.join(', ')} name different accounts in the frozen and restored databases (created_at/community_id differ); no account rows were changed. Resolve by hand (a legitimate community move needs the restored row aligned first).`
    );
}

/**
 * What a replay leaves for the operator to do by hand, printed after the
 * transaction has committed (SQLite and PostgreSQL alike).
 */
function reportReplay(result: ReplayResult): void {
  if (result.conflicts.length > 0)
    console.warn(
      `post-restore: accounts created after the backup conflict with restored identifiers: ${json(result.conflicts)}`
    );
  if (result.removed.length > 0)
    console.warn(
      `post-restore: users deleted after the backup were restored and deactivated: ${result.removed.join(', ')}`
    );
  if (result.missing.length > 0)
    console.warn(
      `post-restore: users with no restored row (created after the backup): ${result.missing.join(', ')}`
    );
}

/*
 * PostgreSQL (issue #325). The replay below takes the same decisions as the
 * SQLite one, from the pure functions above, with rows it reads its own way so
 * that each equals the SQLite `exact` row: every integer that is an id, a
 * count or an epoch is a BigInt, a `timestamp without time zone` is text and a
 * flag is a boolean. A value is always bound as a parameter, never
 * interpolated; a table or column name comes only from the lists below.
 */

/**
 * A postgres.js client opened with the BigInt type
 * (`types: { bigint: postgres.BigInt }`): an int8 column arrives as a BigInt
 * and a BigInt binds as int8. Both clients of the replay are opened this way.
 */
export type ExactPostgres = postgres.Sql<{ bigint: bigint }>;

/** A value as it is bound: text, a number, a flag, a BigInt or NULL. */
type PgParam = postgres.ParameterOrJSON<bigint>;

const TIMESTAMP_TEXT =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/;

/**
 * A `timestamp without time zone` read as text, as the epoch milliseconds it
 * stands for. The columns hold UTC wall-clock (postgresSessionSettings,
 * src/db/index.ts), `to_char` hands back that clock, and the fields are
 * combined as UTC with integer arithmetic only. Never a Date: postgres.js
 * reads the text in the process time zone, one Date is never `Object.is`
 * another, and binding one writes it back as UTC, which shifts the value on a
 * host that is not on UTC. Refuses anything that is not
 * `YYYY-MM-DD HH24:MI:SS.MS`.
 */
export function timestampTextToEpochMs(text: unknown): bigint {
  const match = typeof text === 'string' ? TIMESTAMP_TEXT.exec(text) : null;
  if (!match)
    throw new PostRestoreRefusal(
      'post-restore: a timestamp column did not come back as UTC text (YYYY-MM-DD HH24:MI:SS.MS); no account rows were changed.'
    );
  const [year, month, day, hour, minute, second, ms] = match
    .slice(1)
    .map(Number);
  return (
    BigInt(Date.UTC(year, month - 1, day, hour, minute, second)) + BigInt(ms)
  );
}

/**
 * How a column is read so that its value equals the SQLite `exact` row's, and
 * how it is bound back. `id`: an int4 id or reference, a number postgres.js
 * hands back, read as a BigInt. `bigint`: an int8 epoch or count, read as a
 * BigInt whatever parser the client carries. `timestamp` and `json` are read
 * as text and cast back; a flag is a boolean.
 */
type ColumnKind = 'id' | 'bigint' | 'plain' | 'timestamp' | 'json' | 'boolean';
type Column = readonly [name: string, kind: ColumnKind];

/** The only account columns that are not text: a flag and a community reference. */
const ACCOUNT_KINDS: Record<
  (typeof ACCOUNT_AUTHORITY_COLUMNS)[number],
  ColumnKind
> = {
  is_active: 'boolean',
  role: 'plain',
  community_id: 'id',
  password_hash: 'plain',
  password_algorithm: 'plain',
  password_salt: 'plain',
  password_params: 'plain',
  password_verifier: 'plain',
  email: 'plain',
  email_normalized: 'plain',
  username: 'plain',
  username_normalized: 'plain',
  display_name: 'plain',
  first_name: 'plain',
  last_name: 'plain',
};
const COMMUNITY_KINDS: Record<
  (typeof COMMUNITY_AUTHORITY_COLUMNS)[number],
  ColumnKind
> = {
  is_active: 'boolean',
  deprovisioned_at: 'bigint',
  public_stories: 'boolean',
  beta: 'boolean',
};

/*
 * Fixed column lists. A restored backup is migrated forward before this step
 * runs (docs/OPERATIONS-GOVERNANCE.md 6.5), so both databases carry them.
 */
const ACCOUNT_COLUMNS: readonly Column[] = ACCOUNT_AUTHORITY_COLUMNS.map(
  (name): Column => [name, ACCOUNT_KINDS[name]]
);
const USER_COLUMNS: readonly Column[] = [
  ['id', 'id'],
  ['created_at', 'timestamp'],
  ...ACCOUNT_COLUMNS,
];
const USER_CREATED_COLUMNS: readonly Column[] = [
  ['id', 'id'],
  ['created_at', 'timestamp'],
];
const COMMUNITY_SET_COLUMNS: readonly Column[] = [
  ...COMMUNITY_AUTHORITY_COLUMNS.map((name): Column => [
    name,
    COMMUNITY_KINDS[name],
  ]),
  ['slug', 'plain'],
];
const COMMUNITY_COLUMNS: readonly Column[] = [
  ['id', 'id'],
  ['slug', 'plain'],
  ['created_at', 'timestamp'],
  ...COMMUNITY_AUTHORITY_COLUMNS.map((name): Column => [
    name,
    COMMUNITY_KINDS[name],
  ]),
];
/** (id, slug, created_at): what the lineage check compares for a community. */
const COMMUNITY_IDENTITY_COLUMNS = COMMUNITY_COLUMNS.slice(0, 3);
const COMMUNITY_MARK_COLUMNS: readonly Column[] = [
  ['id', 'id'],
  ['is_active', 'boolean'],
  ['deprovisioned_at', 'bigint'],
];
const AUDIT_COLUMNS: readonly Column[] = [
  ['id', 'id'],
  ['community_id', 'id'],
  ['actor_id', 'id'],
  ['action', 'plain'],
  ['resource_type', 'plain'],
  ['resource_ids', 'json'],
  ['outcome', 'plain'],
  ['ip_address', 'plain'],
  ['user_agent', 'plain'],
  ['created_at', 'timestamp'],
];
const ACCOUNT_ENTRY_COLUMNS: readonly Column[] = AUDIT_COLUMNS.filter(
  ([name]) => ['id', 'action', 'actor_id', 'resource_ids'].includes(name)
);
const DEPROVISION_COLUMNS: readonly Column[] = [
  ['resource_ids', 'json'],
  ['created_at', 'timestamp'],
];
const CLAIM_TOKEN_COLUMNS: readonly Column[] = [
  ['id', 'id'],
  ['community_id', 'id'],
  ['token_hash', 'plain'],
  ['issued_by', 'id'],
  ['created_at', 'bigint'],
  ['expires_at', 'bigint'],
  ['consumed_at', 'bigint'],
  ['consumed_by', 'id'],
  ['superseded_at', 'bigint'],
];
const CLAIM_TOKEN_GUARD_COLUMNS: readonly Column[] = [
  ['community_id', 'id'],
  ['token_hash', 'plain'],
];
const ID_COLUMNS: readonly Column[] = [['id', 'id']];

/** The identifier columns a temporary value stands in for. */
const IDENTIFIER_COLUMNS = [
  'username',
  'username_normalized',
  'email',
  'email_normalized',
] as const;

/**
 * The tables whose id sequences are locked with the tables and restarted
 * last. The replay inserts explicit ids into the first two. The last two
 * cover an account or a community re-created by hand with its frozen id
 * (created after the backup, so its id stands above the restored sequence):
 * the rerun moves their sequences past those ids too, and one that is
 * already past every id is never touched.
 */
const SEQUENCED_TABLES = [
  'audit_entries',
  'claim_tokens',
  'users',
  'communities',
] as const;

const quoted = (name: string) => `"${name}"`;

/** The select item that reads a column as its kind says. */
const readAs = ([name, kind]: Column): string =>
  kind === 'timestamp'
    ? `to_char(${quoted(name)}, 'YYYY-MM-DD HH24:MI:SS.MS') AS ${quoted(name)}`
    : kind === 'json'
      ? `${quoted(name)}::text AS ${quoted(name)}`
      : quoted(name);

/**
 * The placeholder a column's value is bound as (0-based `index`). A timestamp
 * and a jsonb value are cast through text: postgres.js takes the type the
 * server infers for a parameter and applies its own serializer for that type
 * before sending (a jsonb parameter is JSON.stringify'd again, and a
 * timestamp parameter makes a Date round trip in the process time zone, which
 * shifts it on a host that is not on UTC). Bound as text, each goes exactly
 * as it was read.
 */
const bindAs = ([, kind]: Column, index: number): string => {
  const placeholder = `$${index + 1}`;
  return kind === 'timestamp'
    ? `${placeholder}::text::timestamp`
    : kind === 'json'
      ? `${placeholder}::text::jsonb`
      : kind === 'boolean'
        ? `${placeholder}::boolean`
        : placeholder;
};

/**
 * An integer column as the BigInt every lookup, comparison and binding uses.
 * An int4 id arrives as a number; an int8 arrives as a BigInt when the client
 * carries the BigInt type and as text otherwise. A text is an integer only in
 * its plain decimal form: BigInt would also read '' as 0, and '0x10', '0b11'
 * or '0o7' as a number, so anything but optional digits refuses.
 */
const big = (value: unknown): bigint | null => {
  if (value === null) return null;
  try {
    if (
      typeof value === 'bigint' ||
      typeof value === 'number' ||
      (typeof value === 'string' && /^-?[0-9]+$/.test(value))
    )
      return BigInt(value);
  } catch {
    // Not an integer: refused below like any other value.
  }
  throw new PostRestoreRefusal(
    'post-restore: an integer column did not come back as an integer; no account rows were changed.'
  );
};

/** A value to bind: never `undefined`, which postgres.js refuses with a driver error. */
const bindable = (value: unknown): PgParam => {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  )
    return value;
  throw new PostRestoreRefusal(
    'post-restore: a value read from a database cannot be bound back; no account rows were changed.'
  );
};

const first = (rows: Row[]): Row | undefined => rows[0];

/** `SELECT <columns> <query>` on one connection, each row read as its columns say. */
async function pgRows(
  sql: ExactPostgres,
  columns: readonly Column[],
  query: string,
  params: unknown[] = []
): Promise<Row[]> {
  const rows: Row[] = await sql.unsafe(
    `SELECT ${columns.map(readAs).join(', ')} ${query}`,
    params.map(bindable)
  );
  for (const row of rows)
    for (const [name, kind] of columns)
      if (kind === 'id' || kind === 'bigint') row[name] = big(row[name]);
  return rows;
}

const DEPROVISION_SQL =
  "FROM audit_entries WHERE community_id IS NULL AND action = 'system.community.deprovision' AND resource_type = 'system' AND outcome = 'success'";

/** The successful system-level deprovision entries of a PostgreSQL database, `created_at` as epoch milliseconds. */
async function pgDeprovisionEntries(
  fx: ExactPostgres
): Promise<DeprovisionEntry[]> {
  return (await pgRows(fx, DEPROVISION_COLUMNS, DEPROVISION_SQL)).map(
    (entry) => ({
      resource_ids: entry.resource_ids,
      created_atMs: timestampTextToEpochMs(entry.created_at),
    })
  );
}

/** A deprovisioned community's marks (id, is_active, deprovisioned_at) as PostgreSQL reads them. */
async function pgDeprovisionMarks(
  fx: ExactPostgres,
  id: bigint
): Promise<DeprovisionMarks | undefined> {
  return first(
    await pgRows(fx, COMMUNITY_MARK_COLUMNS, 'FROM communities WHERE id = $1', [
      id,
    ])
  ) as DeprovisionMarks | undefined;
}

/** PostgreSQL reads for classifyLineage, then its two refusals. */
async function checkLineagePostgres(
  fx: ExactPostgres,
  tx: ExactPostgres
): Promise<'verified'> {
  const newestAudit = first(
    await pgRows(
      tx,
      AUDIT_COLUMNS,
      'FROM audit_entries ORDER BY id DESC LIMIT 1'
    )
  );
  const newestAuditPair = newestAudit && {
    restored: newestAudit,
    frozen: first(
      await pgRows(fx, AUDIT_COLUMNS, 'FROM audit_entries WHERE id = $1', [
        newestAudit.id,
      ])
    ),
  };
  // The lineage rests on the newest entry no replay can write or alter:
  // not a successful claim, whether or not an earlier replay copied it.
  const anchor =
    newestAudit &&
    first(
      await pgRows(
        tx,
        AUDIT_COLUMNS,
        // PostgreSQL has no `IS 'literal'` predicate (that spelling is
        // SQLite's); on these NOT NULL columns `=` is the same test.
        "FROM audit_entries WHERE NOT (action = 'claim_token.consume' AND outcome = 'success') ORDER BY id DESC LIMIT 1"
      )
    );
  const anchorPair = anchor && {
    restored: anchor,
    frozen: first(
      await pgRows(fx, AUDIT_COLUMNS, 'FROM audit_entries WHERE id = $1', [
        anchor.id,
      ])
    ),
  };
  const newestUser = first(
    await pgRows(
      tx,
      USER_CREATED_COLUMNS,
      'FROM users ORDER BY created_at DESC, id DESC LIMIT 1'
    )
  );
  const newestUserPair = newestUser && {
    restored: newestUser,
    frozen: first(
      await pgRows(fx, USER_CREATED_COLUMNS, 'FROM users WHERE id = $1', [
        newestUser.id,
      ])
    ),
  };
  const frozenCommunities = new Map(
    (await pgRows(fx, COMMUNITY_IDENTITY_COLUMNS, 'FROM communities')).map(
      (row) => [row.id as bigint, row]
    )
  );
  const communities: LineageEvidence['communities'] = (
    await pgRows(tx, COMMUNITY_IDENTITY_COLUMNS, 'FROM communities')
  ).map((row) => ({
    restored: row,
    frozen: frozenCommunities.get(row.id as bigint),
  }));
  // A different slug is accepted for one recorded lifecycle change only: the
  // marks are read when a community differs, and at no other time.
  const differing = differingCommunities(communities);
  for (const c of differing)
    c.marks = await pgDeprovisionMarks(fx, c.restored.id as bigint);
  const { unanchored, mismatched } = classifyLineage({
    newestAudit: newestAuditPair,
    anchor: anchorPair,
    newestUser: newestUserPair,
    communities,
    deprovisions: differing.length > 0 ? await pgDeprovisionEntries(fx) : [],
  });
  // A mismatch is never made safe by an unanchored database beside it: the
  // override skips the whole check, so it is named only when nothing did.
  return lineageRefusal(unanchored, mismatched);
}

/** A column name the replay can quote into SQL text. */
const PLAIN_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * How a column of a replaced table is read and bound, by the type the restored
 * database gives it. A type outside this list refuses: the replay does not
 * know that it can copy such a column exactly.
 */
const kindFor = (dataType: string): ColumnKind => {
  switch (dataType) {
    case 'integer':
    case 'smallint':
      return 'id'; // ids and references, and any other int4: a BigInt
    case 'bigint':
    case 'text':
    case 'character varying':
    case 'numeric':
      return 'plain';
    case 'boolean':
      return 'boolean';
    case 'timestamp without time zone':
      return 'timestamp';
    case 'jsonb':
      return 'json';
    default:
      throw new PostRestoreRefusal(
        `post-restore: a replaced table has a column of type ${dataType}, which the replay cannot copy exactly; no account rows were changed.`
      );
  }
};

/**
 * The columns of `table` in one database, in ordinal order with the type
 * information_schema.columns reports, or none when the table is not there.
 * The table is the one its unqualified name resolves to, which is the one
 * every statement of the replay addresses.
 */
async function columnsOf(
  sql: ExactPostgres,
  table: string
): Promise<Array<{ name: string; dataType: string }>> {
  const rows = await sql.unsafe<{ column_name: string; data_type: string }[]>(
    `SELECT c.column_name, c.data_type
     FROM information_schema.columns c
     WHERE c.table_name = $1
       AND c.table_schema = (
         SELECT n.nspname FROM pg_class cl
         JOIN pg_namespace n ON n.oid = cl.relnamespace
         WHERE cl.oid = to_regclass($1)
       )
     ORDER BY c.ordinal_position`,
    [table]
  );
  return rows.map((row) => ({
    name: row.column_name,
    dataType: row.data_type,
  }));
}

/**
 * The columns a RECONCILED_TABLES table has in both databases, in the frozen
 * order, each read and bound as the restored database types it. Refuses when
 * the table is missing from either database, when a column name cannot be
 * quoted, or when a column has a type the replay cannot copy exactly. (A
 * replaced table missing from the restored database is named before the
 * lock is taken, so it never reaches this check there; one missing from the
 * frozen database is named here, after it.)
 */
async function sharedColumns(
  fx: ExactPostgres,
  tx: ExactPostgres,
  table: string
): Promise<Column[]> {
  const frozenColumns = await columnsOf(fx, table);
  const restoredTypes = new Map(
    (await columnsOf(tx, table)).map((c) => [c.name, c.dataType])
  );
  if (frozenColumns.length === 0 || restoredTypes.size === 0)
    throw new PostRestoreRefusal(
      `post-restore: table ${table} is missing from the ${frozenColumns.length === 0 ? 'frozen' : 'restored'} database, so its rows cannot be replaced; no account rows were changed.`
    );
  const shared: Column[] = [];
  for (const { name } of frozenColumns) {
    const dataType = restoredTypes.get(name);
    if (dataType === undefined) continue;
    if (!PLAIN_NAME.test(name))
      throw new PostRestoreRefusal(
        `post-restore: table ${table} has a column whose name the replay cannot quote; no account rows were changed.`
      );
    shared.push([name, kindFor(dataType)]);
  }
  return shared;
}

/**
 * Every table the replay reads a decision from or writes on the restored
 * database. It names all of them first, then locks all of them in one
 * statement, before its first decision read: a writer that is in flight
 * finishes first, and none can start until the
 * replay's transaction has ended (SHARE ROW EXCLUSIVE lets plain readers
 * through and blocks INSERT, UPDATE and DELETE from other sessions). So no
 * row a decision rests on can change, and none can appear, between the read
 * and the write. A writer that holds a table longer than the lock timeout
 * (10 s) ends the replay with a database error, and nothing is changed. The
 * id sequences are locked right after the tables (lockIdSequences): the
 * table lock stops an INSERT, not an allocation.
 */
const REPLAY_LOCKED_TABLES: readonly string[] = [
  'users',
  'communities',
  'audit_entries',
  'claim_tokens',
  'sessions',
  'login_codes',
  'export_tokens',
  ...RECONCILED_TABLES.map((spec) => spec.name),
];

/**
 * REPLAY_LOCKED_TABLES as LOCK TABLE names them. A name the replay cannot
 * quote refuses.
 */
const replayLockedList = () =>
  REPLAY_LOCKED_TABLES.map((table) => {
    if (!PLAIN_NAME.test(table))
      throw new PostRestoreRefusal(
        'post-restore: a table the replay locks has a name the replay cannot quote; no account rows were changed.'
      );
    return quoted(table);
  }).join(', ');

/**
 * An id sequence's name as PostgreSQL reports it, `schema.name`: the one form
 * the replay resolves, quotes and restarts.
 */
const SEQUENCE_NAME = /^[a-z_][a-z0-9_]*[.][a-z_][a-z0-9_]*$/;

/*
 * Two statements on an id sequence of the restored database, each run through
 * a DO block: ALTER SEQUENCE takes no bind parameters, so the name of the
 * sequence comes from the transaction-local setting `post_restore.sequence`
 * (`set_config(..., true)`, bound), and a value comes from a setting of its
 * own. Each is checked again in the block, in SQL: the name against the one
 * pattern the replay admits (SEQUENCE_NAME), a value as 1 to 19 digits,
 * which a bigint holds.
 */

/**
 * ALTER SEQUENCE ... CACHE <its own cache>: the sequence's lock, taken with
 * a statement that changes nothing (neither `last_value` nor `is_called`
 * moves). ALTER SEQUENCE takes an ACCESS EXCLUSIVE lock on the sequence and
 * holds it to the end of the transaction (LOCK TABLE is refused on a
 * sequence). Only the role that owns the sequence may run it, and the 42501
 * of any other role is the named refusal (sequenceRefusal). The cache is
 * `pg_sequence.seqcache`, which the `pg_sequences` view reports as
 * `cache_size`.
 */
const LOCK_SEQUENCE = `DO $$
DECLARE
  name  text := current_setting('post_restore.sequence');
  cache text := current_setting('post_restore.cache');
  parts text[];
BEGIN
  IF name !~ '^[a-z_][a-z0-9_]*[.][a-z_][a-z0-9_]*$' OR cache !~ '^[0-9]{1,19}$' THEN
    RAISE EXCEPTION 'post-restore: the sequence name or the cache value cannot be used';
  END IF;
  parts := string_to_array(name, '.');
  EXECUTE format('ALTER SEQUENCE %I.%I CACHE %s', parts[1], parts[2], cache::bigint::text);
END
$$`;

/**
 * ALTER SEQUENCE ... RESTART WITH <restart value>, the value from the
 * transaction-local setting `post_restore.restart`: how a sequence is moved
 * (advanceSequencePastCopiedIds).
 */
const RESTART_SEQUENCE = `DO $$
DECLARE
  name    text := current_setting('post_restore.sequence');
  restart text := current_setting('post_restore.restart');
  parts   text[];
BEGIN
  IF name !~ '^[a-z_][a-z0-9_]*[.][a-z_][a-z0-9_]*$' OR restart !~ '^[0-9]{1,19}$' THEN
    RAISE EXCEPTION 'post-restore: the sequence name or the restart value cannot be used';
  END IF;
  parts := string_to_array(name, '.');
  EXECUTE format('ALTER SEQUENCE %I.%I RESTART WITH %s', parts[1], parts[2], restart::bigint::text);
END
$$`;

/**
 * The id sequence of a table of the restored database, resolved once
 * (idSequence): its `schema` and `name` apart, the only form the replay
 * quotes, and its parameters as BigInts.
 */
interface IdSequence {
  /** The table whose `id` column it numbers. */
  table: string;
  schema: string;
  name: string;
  increment: bigint;
  startValue: bigint;
  cache: bigint;
}

/** A sequence relation's own state: `last_value` is NULL until the first `nextval`. */
interface SequenceState {
  last_value: unknown;
  is_called: unknown;
}

/**
 * Resolve the sequence that numbers the `id` column of `table` on the
 * restored database, as the catalogs report it: the one pg_get_serial_sequence
 * names, in its `schema.name` form with plain identifiers, with its
 * increment, its start value and its cache. Refuses, naming the table, when
 * there is no such sequence or it is not one the replay can use.
 */
async function idSequence(
  tx: ExactPostgres,
  table: string
): Promise<IdSequence> {
  if (!PLAIN_NAME.test(table))
    throw new PostRestoreRefusal(
      'post-restore: a table whose id sequence the replay moves has a name the replay cannot quote; no account rows were changed.'
    );
  const noSequence = `post-restore: the restored ${table} table has no id sequence, so the next application write cannot be kept clear of the copied ids; no account rows were changed.`;
  const unusable = `post-restore: the id sequence of the restored ${table} table is not one the replay can move, so the next application write cannot be kept clear of the copied ids; no account rows were changed.`;
  const [owner] = await tx.unsafe<{ name: string | null }[]>(
    "SELECT pg_get_serial_sequence($1, 'id') AS name",
    [table]
  );
  const reported = owner?.name;
  if (!reported) throw new PostRestoreRefusal(noSequence);
  // The reported name is a value: it is bound to resolve the relation, and
  // only its `schema.name` form with plain identifiers is accepted.
  if (!SEQUENCE_NAME.test(reported)) throw new PostRestoreRefusal(unusable);
  const [sequence] = await tx.unsafe<
    {
      schema: string;
      name: string;
      increment_by: unknown;
      start_value: unknown;
      cache_size: unknown;
    }[]
  >(
    `SELECT n.nspname AS schema, c.relname AS name, s.increment_by AS increment_by, s.start_value AS start_value, s.cache_size AS cache_size
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_sequences s ON s.schemaname = n.nspname AND s.sequencename = c.relname
     WHERE c.oid = to_regclass($1)`,
    [reported]
  );
  if (
    !sequence ||
    !PLAIN_NAME.test(sequence.schema) ||
    !PLAIN_NAME.test(sequence.name)
  )
    throw new PostRestoreRefusal(noSequence);
  const increment = big(sequence.increment_by);
  const startValue = big(sequence.start_value);
  const cache = big(sequence.cache_size);
  if (
    increment === null ||
    increment <= 0n ||
    startValue === null ||
    cache === null ||
    cache <= 0n
  )
    throw new PostRestoreRefusal(unusable);
  return {
    table,
    schema: sequence.schema,
    name: sequence.name,
    increment,
    startValue,
    cache,
  };
}

/**
 * What an error of a statement on `table`'s id sequence is: a 42501 is the
 * named refusal (only the role that owns the sequence, the one that ran the
 * migrations, may lock, read and restart it), anything else is given back as
 * it came, for the caller to print as one sentence.
 */
const sequenceRefusal = (table: string, error: unknown): unknown =>
  (error as { code?: unknown }).code === '42501'
    ? new PostRestoreRefusal(
        `post-restore: the replay must own the id sequence of table ${table} to move it past the copied ids (run the command as the role that ran the migrations); no account rows were changed.`
      )
    : error;

/**
 * Lock the id sequences of SEQUENCED_TABLES on the restored database, in
 * list order, before anything reads the tables: called right after the LOCK
 * TABLE statement, and each lock stands until the transaction ends. The table
 * lock stops an INSERT, not an allocation. A maintenance connection can call
 * `nextval` on the sequence itself without writing a row, and reserve ids
 * between the state the replay reads and the restart it runs: restarted
 * behind those ids, the sequence would hand them out again. So the lock is
 * taken first, with a statement that changes nothing (LOCK_SEQUENCE), and an
 * allocation made meanwhile waits for the replay to end and finds the
 * restarted sequence. Returns the sequences it resolved: the restart at the
 * end runs on exactly those.
 */
async function lockIdSequences(tx: ExactPostgres): Promise<IdSequence[]> {
  const sequences: IdSequence[] = [];
  for (const table of SEQUENCED_TABLES) {
    const sequence = await idSequence(tx, table);
    // Bound, never written into SQL text: the qualified name and the cache,
    // as decimal text.
    await tx.unsafe(
      `SELECT set_config('post_restore.sequence', $1, true), set_config('post_restore.cache', $2, true)`,
      [`${sequence.schema}.${sequence.name}`, sequence.cache.toString()]
    );
    try {
      await tx.unsafe(LOCK_SEQUENCE);
    } catch (error) {
      throw sequenceRefusal(table, error);
    }
    sequences.push(sequence);
  }
  return sequences;
}

/**
 * Move `sequence` past every id the replay copied into its table, and never
 * backwards. An INSERT with an explicit id does not move a sequence, so
 * without this the application's next audit or claim-token write would fail
 * on a duplicate key, and the application swallows an audit write failure.
 *
 * ALTER SEQUENCE ... RESTART is a catalog update: it rolls back with the
 * transaction, unlike setval, which a rollback never undoes. The sequence was
 * locked at the start of this transaction (lockIdSequences, before any table
 * was read), and `last_value` and `is_called` are read from the sequence
 * relation itself, under that lock: no `nextval` can have run since the ids
 * to pass were read, so a read-then-restart can never reissue an id.
 * (`pg_sequences.last_value` is not read: it is NULL both for a sequence never
 * used and for a role without SELECT on it.) It runs last, after the final
 * purge: a refusal, or a failed COMMIT, leaves the sequences exactly as they
 * were.
 */
async function advanceSequencePastCopiedIds(
  tx: ExactPostgres,
  sequence: IdSequence
): Promise<void> {
  const { table, increment, startValue } = sequence;
  const unusable = `post-restore: the id sequence of the restored ${table} table is not one the replay can move, so the next application write cannot be kept clear of the copied ids; no account rows were changed.`;
  // The sequence relation itself: the exact state.
  let state: SequenceState | undefined;
  try {
    [state] = await tx.unsafe<SequenceState[]>(
      `SELECT last_value, is_called FROM ${quoted(sequence.schema)}.${quoted(sequence.name)}`
    );
  } catch (error) {
    // A role without SELECT on the sequence fails here.
    throw sequenceRefusal(table, error);
  }
  if (!state || typeof state.is_called !== 'boolean')
    throw new PostRestoreRefusal(unusable);
  const lastValue = big(state.last_value);
  const [greatest] = await tx.unsafe<{ max_id: unknown }[]>(
    `SELECT max(id) AS max_id FROM ${quoted(table)}`
  );
  const maxId = big(greatest?.max_id);
  // The table holds no row: nothing was copied, the sequence needs no move.
  if (maxId === null) return;
  // The id the next plain INSERT takes: the one after the last one issued,
  // the one a `setval(..., false)` stood on, or the start value of a sequence
  // that has issued none.
  const nextId =
    lastValue === null
      ? startValue
      : state.is_called
        ? lastValue + increment
        : lastValue;
  // Already past every copied id: untouched, so it never moves backwards.
  if (nextId > maxId) return;
  // Bound, never written into SQL text: the qualified name and the restart
  // value, as decimal text.
  await tx.unsafe(
    `SELECT set_config('post_restore.sequence', $1, true), set_config('post_restore.restart', $2, true)`,
    [`${sequence.schema}.${sequence.name}`, (maxId + increment).toString()]
  );
  try {
    await tx.unsafe(RESTART_SEQUENCE);
  } catch (error) {
    throw sequenceRefusal(table, error);
  }
}

/** The two int4 keys of the post-restore advisory lock: a fixed pair. */
const REPLAY_LOCK_KEYS = [40937, 325136] as const;

/**
 * Prove, inside the transaction that reads the frozen database, that it is
 * neither a standby nor a replication subscriber, and refuse otherwise. The
 * advisory-lock proof (assertDistinctDatabases) cannot tell a replica from
 * another database: a standby is a lock space of its own, so with the frozen
 * URL on the standby of the restored database's cluster (or on the primary of
 * a cluster it streams from) both locks are taken, and the purge commits on
 * the primary. `pg_is_in_recovery()` is true on a standby and false on a
 * primary; a subscriber can receive what is written to the restored database.
 * The subscriptions are counted from `pg_subscription`, a catalog of the
 * whole cluster: a subscription of any database there refuses, which errs on
 * the safe side. One query, and an answer that is not the exact boolean
 * `false` refuses.
 *
 * Limit: a copy fed by some other mechanism (a dump loaded again, a
 * file-level copy) is neither a standby nor a subscriber, and is not
 * detected here.
 */
async function assertSourceNotReplicated(fx: ExactPostgres): Promise<void> {
  const [row] = await fx.unsafe<{ standby: unknown; subscriber: unknown }[]>(
    'SELECT pg_is_in_recovery() AS standby, (SELECT count(*) FROM pg_subscription) > 0 AS subscriber'
  );
  if (row?.standby === true)
    throw new PostRestoreRefusal(
      'post-restore: the frozen database is a standby (in recovery), so it cannot be told from its primary: point POST_RESTORE_FROZEN_DATABASE_URL at the primary; nothing was changed.'
    );
  if (row?.subscriber === true)
    throw new PostRestoreRefusal(
      'post-restore: the frozen database is a replication subscriber, so a purge of the restored database could replicate to it; nothing was changed.'
    );
  if (row?.standby !== false || row?.subscriber !== false)
    throw new PostRestoreRefusal(
      'post-restore: the frozen database did not answer whether it is a standby or a replication subscriber, so it cannot be proved to be neither; nothing was changed.'
    );
}

/**
 * Prove, inside the transaction that writes, that the restored database is a
 * primary, and refuse otherwise: a standby takes no write, and
 * `pg_is_in_recovery()` is true there. An answer that is not the exact
 * boolean `false` refuses.
 */
async function assertWritablePrimary(tx: ExactPostgres): Promise<void> {
  const [row] = await tx.unsafe<{ standby: unknown }[]>(
    'SELECT pg_is_in_recovery() AS standby'
  );
  if (row?.standby !== false)
    throw new PostRestoreRefusal(
      'post-restore: the restored database is a standby (in recovery) and cannot be written; nothing was changed.'
    );
}

/**
 * Prove that the restored transaction and the frozen transaction are two
 * databases, and refuse otherwise. An advisory lock lives inside one database:
 * one key cannot be held by two sessions of the same database, and it is free
 * in every other, whatever the cluster or the connection string that names
 * it. So a lock the restored transaction holds and the frozen transaction
 * cannot take is the same database by another spelling: there the credential
 * purge would write to the frozen database. A lock the restored transaction
 * cannot take at all belongs to another run. Every answer that is not
 * exactly `true` refuses.
 *
 * Call it only inside the two transactions it protects, never on a client
 * between two transactions: a transaction is pinned to its connection, so the
 * backend that answered is the one that writes and reads (a reconnect fails
 * the transaction instead of moving it), and a proof made elsewhere could
 * stand for neither. The locks are transaction-level: each is given back when
 * its transaction ends and held until then, so no second run takes the
 * restored database while this one purges or replays. One client for both is
 * one connection, so one database: its caller refuses before any transaction
 * opens (two different servers can give two connections the same pid number,
 * so a pid compares nothing).
 *
 * Limit: a streaming replica is another lock space, so that alias is not
 * detected here; assertSourceNotReplicated refuses a standby source first.
 */
export async function assertDistinctDatabases(
  tx: ExactPostgres,
  fx: ExactPostgres
): Promise<void> {
  const tryLock = async (sql: ExactPostgres, statement: string) =>
    first(
      await sql.unsafe<{ taken: unknown }[]>(statement, [...REPLAY_LOCK_KEYS])
    )?.taken;
  if (
    (await tryLock(
      tx,
      'SELECT pg_try_advisory_xact_lock($1::int, $2::int) AS taken'
    )) !== true
  )
    throw new PostRestoreRefusal(
      'post-restore: another post-restore run is holding the restored database; nothing was changed.'
    );
  if (
    (await tryLock(
      fx,
      'SELECT pg_try_advisory_xact_lock_shared($1::int, $2::int) AS taken'
    )) !== true
  )
    throw new PostRestoreRefusal(
      'post-restore: DATABASE_URL and POST_RESTORE_FROZEN_DATABASE_URL are the same database, so the purge would write to the frozen database; nothing was changed.'
    );
}

/**
 * replayAccountChanges on PostgreSQL (issue #325): the same decisions, in the
 * same order, taken by the pure functions from rows read as the SQLite
 * `exact` rows, with its own refusals where a database can differ. The purge
 * at the end of the replay must never reach the frozen database, and a proof
 * of that stands only for the transactions that then write and read. So the
 * restored transaction is opened at READ COMMITTED (explicitly: a role or a
 * database default of REPEATABLE READ would give it a snapshot taken before
 * its locks, and an account committed while it waits for them would stay
 * invisible, and active, behind a replay that reports success); the frozen
 * database is opened inside it, in one read-only REPEATABLE READ transaction;
 * and every proof runs inside the two of them, before the first write. In
 * order: the restored transaction names every table the replay reads a
 * decision from or writes (REPLAY_LOCKED_TABLES: one bound to_regclass query
 * per table); the frozen database is proved to be neither a standby nor a
 * replication subscriber (assertSourceNotReplicated), the restored one to be
 * a primary (assertWritablePrimary) and the two to be two databases
 * (assertDistinctDatabases); then the tables are locked, then the id
 * sequences (lockIdSequences), and only then is a row read. One transaction
 * on the restored database holds every read and write, so a refusal rolls
 * everything back. `frozen` and `restored` are clients opened with the BigInt
 * type (ExactPostgres). The credential purge then runs once more, in the same
 * transaction: the replay can restore credential material, and the
 * session-revocation triggers on users and communities delete sessions on
 * the way.
 *
 * Last of all, after that purge, the id sequences of SEQUENCED_TABLES are
 * moved past the ids the replay copied, or a re-created row carries
 * (advanceSequencePastCopiedIds): with ALTER SEQUENCE ... RESTART, which
 * rolls back with the transaction, so a refusal or a failed COMMIT leaves
 * them exactly as they were. Each was locked before any table was read, so
 * no allocation ran between the ids the replay read and the restart: ids are
 * never issued twice.
 */
export async function replayAccountChangesPostgres(
  frozen: ExactPostgres,
  restored: ExactPostgres,
  /** Entries with a greater audit id are read; a BigInt carries one past 2^53. */
  afterAuditId: number | bigint,
  options: { tempSource?: () => string; allowUnrelatedLineage?: boolean } = {}
): Promise<ReplayResult> {
  // A number past 2^53 may stand for either of two audit ids: refused here,
  // before anything is read, rather than replayed from another id.
  checkAfterAuditId(afterAuditId);
  // One client for both is one connection, so one database: refused before
  // any transaction opens (the proofs below need two).
  if (frozen === restored)
    throw new PostRestoreRefusal(
      'post-restore: the restored and the frozen database are one connection, so one database; nothing was changed.'
    );
  const result: ReplayResult = {
    replayed: [],
    missing: [],
    removed: [],
    conflicts: [],
    lineage: 'skipped',
    reconciled: {},
    communitiesUpdated: [],
  };
  const nextToken = options.tempSource ?? randomUUID;
  await restored.begin('ISOLATION LEVEL READ COMMITTED', (tx) =>
    frozen.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', async (fx) => {
      // Name every table the lock below needs, before SET LOCAL and the
      // lock: a table the restored database lacks would otherwise end the
      // replay at that lock as a nameless database error (42P01), and a named
      // refusal would never be reached. One bound query per table
      // (REPLAY_LOCKED_TABLES): to_regclass reads NULL for a table that is
      // not there.
      for (const table of REPLAY_LOCKED_TABLES) {
        const [relation] = await tx.unsafe<{ relation: unknown }[]>(
          'SELECT to_regclass($1) AS relation',
          [table]
        );
        if (!relation || relation.relation === null)
          throw new PostRestoreRefusal(
            `post-restore: table ${table} is missing from the restored database, so the replay cannot lock it; no account rows were changed.`
          );
      }
      await tx.unsafe("SET LOCAL lock_timeout = '10s'");
      // The proofs, inside the two transactions that then write and read: a
      // transaction is pinned to its connection, so the backend that answers
      // here is the one that writes and reads.
      await assertSourceNotReplicated(fx);
      await assertWritablePrimary(tx);
      await assertDistinctDatabases(tx, fx);
      // Lock: a writer that is in flight finishes before the first read
      // below, and none can start until this transaction has ended. A lock
      // not granted in 10 s is a database error (55P03), and nothing is
      // changed.
      await tx.unsafe(
        `LOCK TABLE ${replayLockedList()} IN SHARE ROW EXCLUSIVE MODE`
      );
      // The id sequences too, before anything reads the tables: the table
      // lock stops an INSERT, not an allocation. The restart at the end runs
      // on the sequences resolved and locked here.
      const idSequences = await lockIdSequences(tx);
      // Lineage first (fail closed, before any write).
      if (!options.allowUnrelatedLineage) {
        await checkLineagePostgres(fx, tx);
        result.lineage = 'verified';
      }
      const placeholders = ACCOUNT_CHANGE_AUDIT_ACTIONS.map(
        (_, i) => `$${i + 2}`
      ).join(',');
      // Bound as a BigInt: the id is exact, whatever its size.
      const entries: AccountChangeEntry[] = (
        await pgRows(
          fx,
          ACCOUNT_ENTRY_COLUMNS,
          `FROM audit_entries WHERE id > $1 AND outcome = 'success' AND action IN (${placeholders})`,
          [BigInt(afterAuditId), ...ACCOUNT_CHANGE_AUDIT_ACTIONS]
        )
      ).map((entry) => ({
        id: entry.id as bigint,
        action: entry.action as string,
        actor_id: entry.actor_id as bigint | null,
        resource_ids: entry.resource_ids as string | null,
      }));
      // The audit log is only an extra signal (password changes and user
      // updates commit before their audit write, and audit failures are
      // swallowed), so the frozen and restored account rows are compared
      // directly, on every security-relevant column, as on SQLite.
      const frozenRows = await pgRows(fx, USER_COLUMNS, 'FROM users');
      const idOf = (row: Row) => row.id as bigint;
      const frozenById = new Map(frozenRows.map((r) => [idOf(r), r]));
      const restoredRows = await pgRows(tx, USER_COLUMNS, 'FROM users');
      const restoredById = new Map(restoredRows.map((r) => [idOf(r), r]));
      const { userIds, ambiguous } = selectAccounts(
        frozenRows,
        restoredRows,
        entries
      );
      refuseAmbiguous(ambiguous);

      // Row locks, in the order the application takes these locks
      // (admin.repository.ts): every community, then every user. The tables
      // have been locked since the first statements of this transaction, so
      // no other writer holds or reaches these rows; the statements are kept
      // as they were.
      await tx.unsafe('SELECT id FROM communities ORDER BY id FOR UPDATE');
      await tx.unsafe('SELECT id FROM users ORDER BY id FOR UPDATE');
      const exists = async (id: bigint) =>
        (await tx.unsafe('SELECT 1 FROM users WHERE id = $1', [id])).length > 0;
      const taken = async (t: string, e: string) =>
        (
          await tx.unsafe(
            'SELECT 1 FROM users WHERE username = $1 OR username_normalized = $1 OR email = $2 OR email_normalized = $2 LIMIT 1',
            [t, e]
          )
        ).length > 0;
      const holder = async (v: string) =>
        first(
          await pgRows(
            tx,
            ID_COLUMNS,
            'FROM users WHERE username = $1 OR username_normalized = $1 OR email = $1 OR email_normalized = $1 LIMIT 1',
            [v]
          )
        );
      const stage =
        'UPDATE users SET username = $1, username_normalized = $2, email = $3, email_normalized = $4 WHERE id = $5';
      const tombstoned =
        'UPDATE users SET is_active = $1::boolean, username = $2, username_normalized = $3, email = $4, email_normalized = $5 WHERE id = $6';
      const updateUser = `UPDATE users SET ${ACCOUNT_COLUMNS.map(
        (c, i) => `${quoted(c[0])} = ${bindAs(c, i)}`
      ).join(', ')} WHERE id = $${ACCOUNT_COLUMNS.length + 1}`;
      const missing: bigint[] = [];
      const rows: Array<{ id: bigint; row: Row }> = [];
      const reserved = new Set<string>(); // final values and generated values
      for (const id of userIds) {
        const row = frozenById.get(id);
        if (!row) continue;
        if (!(await exists(id))) {
          missing.push(id);
          continue;
        }
        rows.push({ id, row });
        for (const c of IDENTIFIER_COLUMNS)
          if (typeof row[c] === 'string') reserved.add(row[c] as string);
      }
      // Unique identifiers can be swapped between users after the backup, or
      // still held by an account deleted afterwards. So, as on SQLite, every
      // final value is reserved, each affected user is staged onto a
      // temporary and the finals are applied last, all in this one
      // transaction. A temporary is protected by an explicit disjointness
      // check, not by its shape: it must equal no stored identifier, no final
      // value and no other generated value.
      const generate = async (prefix: string, id: bigint) => {
        for (let attempt = 0; attempt < 100; attempt++) {
          const t = `${prefix} ${nextToken()} ${id}`;
          const e = `${t}@replay.invalid`;
          if (reserved.has(t) || reserved.has(e) || (await taken(t, e)))
            continue;
          reserved.add(t);
          reserved.add(e);
          return { t, e };
        }
        throw new PostRestoreRefusal(
          'post-restore: no collision-free temporary found'
        );
      };
      // Deleted after the backup: deactivate and release the identifiers.
      for (const id of restoredById.keys())
        if (!frozenById.has(id)) {
          const { t, e } = await generate('restore-removed', id);
          await tx.unsafe(tombstoned, [false, t, t, e, e, id]);
          result.removed.push(reportId(id));
        }
      for (const { id } of rows) {
        const { t, e } = await generate('replay tmp', id);
        await tx.unsafe(stage, [t, t, e, e, id]);
      }
      for (const { id, row } of rows) {
        await tx.unsafe(
          updateUser,
          ACCOUNT_COLUMNS.map(([name]) => bindable(row[name])).concat(id)
        );
        result.replayed.push(reportId(id));
      }

      // Authority tables, replaced from the frozen database after the account
      // replay (same transaction, lineage already proven).
      const userIdsNow = new Set(
        (await pgRows(tx, ID_COLUMNS, 'FROM users')).map(idOf)
      );
      const communityIdsNow = new Set(
        (await pgRows(tx, ID_COLUMNS, 'FROM communities')).map(idOf)
      );
      for (const spec of RECONCILED_TABLES) {
        const shared = await sharedColumns(fx, tx, spec.name);
        const rowsF = await pgRows(fx, shared, `FROM ${quoted(spec.name)}`);
        await tx.unsafe(`DELETE FROM ${quoted(spec.name)}`);
        const insert = `INSERT INTO ${quoted(spec.name)} (${shared
          .map(([name]) => quoted(name))
          .join(', ')}) VALUES (${shared.map(bindAs).join(', ')})`;
        const tally = { copied: 0, skipped: 0, actorsNulled: 0 };
        for (const r of rowsF) {
          // Skip (and count) rows naming a user or a community with no
          // restored row: every foreign key is enforced here, so inserting one
          // would abort the whole replay.
          const action = authorityRowAction(
            spec,
            r,
            userIdsNow,
            communityIdsNow
          );
          if (action === 'skip') tally.skipped++;
          else {
            for (const c of action.nullColumns) {
              r[c] = null;
              tally.actorsNulled++;
            }
            await tx.unsafe(
              insert,
              shared.map(([name]) => bindable(r[name]))
            );
            tally.copied++;
          }
        }
        result.reconciled[spec.name] = tally;
      }

      // Claim history: a consumed claim token is the evidence that a community
      // was claimed, so a community claimed after the backup must not become
      // claimable again (bootstrap.repository.ts
      // communityUnclaimedAndEmptySql). Consumed or superseded tokens and the
      // successful-claim audit entries are copied for restored communities,
      // with the same skip and null rules as on SQLite.
      const upsertToken = `INSERT INTO claim_tokens (${CLAIM_TOKEN_COLUMNS.map(
        ([name]) => quoted(name)
      ).join(', ')}) VALUES (${CLAIM_TOKEN_COLUMNS.map(bindAs).join(', ')})
         ON CONFLICT (id) DO UPDATE SET issued_by = EXCLUDED.issued_by, consumed_at = EXCLUDED.consumed_at, consumed_by = EXCLUDED.consumed_by, superseded_at = EXCLUDED.superseded_at`;
      const tally = { copied: 0, skipped: 0, actorsNulled: 0 };
      for (const r of await pgRows(
        fx,
        CLAIM_TOKEN_COLUMNS,
        'FROM claim_tokens WHERE consumed_at IS NOT NULL OR superseded_at IS NOT NULL'
      )) {
        const action = claimTokenAction(r, userIdsNow, communityIdsNow);
        if (action === 'skip') {
          tally.skipped++;
          continue;
        }
        for (const c of action.nullColumns) {
          r[c] = null;
          tally.actorsNulled++;
        }
        // A guard SQLite has not: the upsert would move another token onto
        // this one, and a token is evidence. The id must already be the same
        // token (same community, same hash), else nothing is changed.
        const held = first(
          await pgRows(
            tx,
            CLAIM_TOKEN_GUARD_COLUMNS,
            'FROM claim_tokens WHERE id = $1',
            [r.id]
          )
        );
        if (
          held &&
          (held.community_id !== r.community_id ||
            held.token_hash !== r.token_hash)
        )
          throw new PostRestoreRefusal(
            `post-restore: claim token ${r.id} of the restored database is not the frozen claim token ${r.id} (another community or token hash); no account rows were changed.`
          );
        await tx.unsafe(
          upsertToken,
          CLAIM_TOKEN_COLUMNS.map(([name]) => bindable(r[name]))
        );
        tally.copied++;
      }
      result.reconciled.claim_tokens = tally;

      // Every successful claim entry, not only those past the restored
      // maximum: on a rerun the entries an earlier replay copied, and those it
      // skipped because the community had no restored row yet, sit at or below
      // that maximum.
      const insertAudit = `INSERT INTO audit_entries (${AUDIT_COLUMNS.map(
        ([name]) => quoted(name)
      ).join(', ')}) VALUES (${AUDIT_COLUMNS.map(bindAs).join(', ')})`;
      const auditTally = { copied: 0, skipped: 0, actorsNulled: 0 };
      for (const r of await pgRows(
        fx,
        AUDIT_COLUMNS,
        "FROM audit_entries WHERE action = 'claim_token.consume' AND outcome = 'success'"
      )) {
        const earlier = first(
          await pgRows(tx, AUDIT_COLUMNS, 'FROM audit_entries WHERE id = $1', [
            r.id,
          ])
        );
        // A guard SQLite has not: an occupied id that is another entry (an
        // earlier restore rolled the sequence back, or something else wrote
        // there) would pass for the claim, stay in place, and the frozen
        // claim entry would never be copied. The id must already be the same
        // entry, else nothing is changed.
        if (earlier && !isSameClaimEntry(r, earlier))
          throw new PostRestoreRefusal(
            `post-restore: audit entry ${r.id} of the restored database is another entry, not the frozen claim entry with that id; no account rows were changed.`
          );
        const action = claimAuditAction(
          r,
          earlier,
          userIdsNow,
          communityIdsNow
        );
        if (action === 'keep') continue;
        if (action === 'restoreActor') {
          // The copy an earlier replay made without its actor, identical
          // otherwise, now that the account has a restored row again.
          await tx.unsafe(
            'UPDATE audit_entries SET actor_id = $1 WHERE id = $2',
            [bindable(r.actor_id), bindable(r.id)]
          );
          auditTally.copied++;
          continue;
        }
        if (action === 'skip') {
          auditTally.skipped++;
          continue;
        }
        // The claiming account was created after the backup: keep the claim
        // evidence, drop the actor reference.
        if (action.nullActor) {
          r.actor_id = null;
          auditTally.actorsNulled++;
        }
        await tx.unsafe(
          insertAudit,
          AUDIT_COLUMNS.map(([name]) => bindable(r[name]))
        );
        auditTally.copied++;
      }
      result.reconciled.claim_audit = auditTally;

      // Community enable/withdrawal flags, and the tombstone slug of a
      // community deprovisioned since the backup: the deprovision freed the
      // old slug, which a community created since can hold in the frozen
      // database alone.
      const restoredCommunities = new Map(
        (await pgRows(tx, COMMUNITY_COLUMNS, 'FROM communities')).map(
          (r) => [idOf(r), r] as const
        )
      );
      const frozenCommunities = await pgRows(
        fx,
        COMMUNITY_COLUMNS,
        'FROM communities'
      );
      // One frozen snapshot: the deprovision entries are read once.
      const deprovisions = await pgDeprovisionEntries(fx);
      const tombstones = new Map<bigint, string>(); // community id -> slug to copy
      for (const fc of frozenCommunities) {
        const rc = restoredCommunities.get(idOf(fc));
        if (!(rc && typeof fc.slug === 'string' && fc.slug !== rc.slug))
          continue;
        const marks = await pgDeprovisionMarks(fx, idOf(fc));
        if (isDeprovisionedSinceBackup(rc, fc, marks, deprovisions))
          tombstones.set(idOf(fc), fc.slug);
      }
      // Two passes. A restored community can still hold the tombstone slug
      // another one is about to receive (the writer takes the first free
      // candidate, so that slug was freed first): each such holder moves to a
      // temporary slug before any final one is applied. A holder that keeps
      // its slug would put two communities on one slug, which the unique
      // index forbids: refused, before anything is kept.
      const holderOf = new Map<string, bigint>(); // restored slug -> community id
      for (const [id, rc] of restoredCommunities)
        if (typeof rc.slug === 'string') holderOf.set(rc.slug, id);
      const slugTaken = async (slug: string) =>
        (
          await tx.unsafe('SELECT 1 FROM communities WHERE slug = $1 LIMIT 1', [
            slug,
          ])
        ).length > 0;
      const finalSlugs = new Set(tombstones.values());
      const temporarySlug = async (id: bigint) => {
        for (let attempt = 0; attempt < 100; attempt++) {
          const t = `restore-slug ${nextToken()} ${id}`;
          if (!finalSlugs.has(t) && !(await slugTaken(t))) return t;
        }
        throw new PostRestoreRefusal(
          'post-restore: no collision-free temporary found'
        );
      };
      for (const [id, slug] of tombstones) {
        const holderId = holderOf.get(slug);
        if (holderId === undefined) continue;
        if (!tombstones.has(holderId)) {
          // The slug is a value a database holds. It is printed only when it
          // is the tombstone pattern of community `id`, checked again here,
          // where it would be printed: otherwise the refusal names neither.
          const verified = new RegExp(
            `^deprovisioned-${id}${TOMBSTONE_SLUG_SUFFIX}$`
          ).test(slug);
          throw new PostRestoreRefusal(
            `post-restore: the tombstone slug${verified ? ` ${slug}` : ''} of community ${id} is held by community ${holderId} in the restored database; no rows were changed.`
          );
        }
        await tx.unsafe('UPDATE communities SET slug = $1 WHERE id = $2', [
          await temporarySlug(holderId),
          holderId,
        ]);
      }
      const updateCommunity = `UPDATE communities SET ${COMMUNITY_SET_COLUMNS.map(
        (c, i) => `${quoted(c[0])} = ${bindAs(c, i)}`
      ).join(', ')} WHERE id = $${COMMUNITY_SET_COLUMNS.length + 1}`;
      for (const fc of frozenCommunities) {
        const id = idOf(fc);
        const rc = restoredCommunities.get(id);
        if (!rc) continue;
        const tombstone = tombstones.get(id);
        if (!communityNeedsUpdate(fc, rc, tombstone !== undefined)) continue;
        await tx.unsafe(updateCommunity, [
          ...COMMUNITY_AUTHORITY_COLUMNS.map((c) => bindable(fc[c])),
          bindable(tombstone ?? rc.slug),
          id,
        ]);
        result.communitiesUpdated.push(reportId(id));
      }

      // Accounts created after the backup cannot be re-created here: report
      // any identifier a restored account still holds, so the re-creation
      // will not fail.
      for (const id of missing) {
        const row = frozenById.get(id);
        if (!row) continue;
        for (const c of IDENTIFIER_COLUMNS) {
          const v = row[c];
          const held = typeof v === 'string' ? await holder(v) : undefined;
          if (held)
            result.conflicts.push({
              id: reportId(id),
              column: c,
              heldBy: reportId(idOf(held)),
            });
        }
      }
      result.missing = missing.map(reportId);

      // The replay may restore credential material, and the revocation
      // triggers above have deleted sessions: purge again, in this transaction.
      await purgePostgres(tx, Date.now());
      // LAST of all, after the purge, the id sequences (one at a time), on
      // the ones locked at the start: they restart transactionally, so a
      // refusal in a later one rolls the earlier ones back with the rows, and
      // a failed COMMIT leaves all of them as they were. They never move
      // backwards.
      for (const sequence of idSequences)
        await advanceSequencePastCopiedIds(tx, sequence);
    })
  );
  reportReplay(result);
  return result;
}

const USAGE =
  'usage: post-restore.ts sqlite <restored-file> [--replay-from <frozen-db> --after-audit-id <n>] | postgres [--replay-from --after-audit-id <n> [--allow-unrelated-lineage]] (the database URLs come from the environment)';

const IS_POSTGRES_URL = /^postgres(ql)?:\/\//;

type SqliteArgs = {
  profile: 'sqlite';
  file: string;
  replayFrom?: string;
  afterAuditId?: number;
  allowUnrelatedLineage?: boolean;
};

type PostgresArgs =
  | { profile: 'postgres'; replay: false }
  | {
      profile: 'postgres';
      replay: true;
      afterAuditId: bigint;
      allowUnrelatedLineage: boolean;
    };

function parseArgs(argv: string[]): SqliteArgs | PostgresArgs {
  const [profile, ...rest] = argv;
  if (profile === 'postgres') {
    // The credentials never ride in argv (process list, shell history): the
    // restored database comes from DATABASE_URL and the frozen one from
    // POST_RESTORE_FROZEN_DATABASE_URL. So --replay-from is a bare switch, and
    // no argument is ever echoed back.
    let replayFrom = false;
    let allowUnrelatedLineage = false;
    let afterAuditId: bigint | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--replay-from') {
        // A value after it would be the frozen database's URL.
        if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--'))
          throw new PostRestoreRefusal(
            'post-restore: --replay-from takes no value: set POST_RESTORE_FROZEN_DATABASE_URL in the environment, because the frozen database URL must never be an argument.'
          );
        replayFrom = true;
      } else if (arg === '--allow-unrelated-lineage') {
        // DANGEROUS: skips the ancestry check; ids may name different people.
        allowUnrelatedLineage = true;
      } else if (arg === '--after-audit-id') {
        const value = rest[i + 1] ?? '';
        // Digits only and at most 2^63 - 1. The id is passed on as a BigInt,
        // so one past 2^53 is still exactly the entry it names.
        if (!/^\d+$/.test(value) || BigInt(value) > 2n ** 63n - 1n)
          throw new PostRestoreRefusal(
            '--after-audit-id must be a non-negative integer that fits 64 bits'
          );
        afterAuditId = BigInt(value);
        i += 1;
      } else
        throw new PostRestoreRefusal(
          'postgres takes only --replay-from, --after-audit-id and --allow-unrelated-lineage: set DATABASE_URL in the environment, because a database URL must never be an argument'
        );
    }
    if (replayFrom !== (afterAuditId !== undefined))
      throw new PostRestoreRefusal(
        '--replay-from and --after-audit-id go together'
      );
    if (!replayFrom && allowUnrelatedLineage)
      throw new PostRestoreRefusal(
        '--allow-unrelated-lineage only applies to a replay (--replay-from)'
      );
    return afterAuditId === undefined
      ? { profile, replay: false }
      : { profile, replay: true, afterAuditId, allowUnrelatedLineage };
  }
  if (profile !== 'sqlite' || !rest[0]) throw new PostRestoreRefusal(USAGE);
  const out: SqliteArgs = { profile, file: rest[0] };
  for (let i = 1; i < rest.length; i += 2) {
    if (rest[i] === '--replay-from') {
      // Without a value this used to purge only and exit 0: an operator who
      // asked for a replay silently got none.
      if (rest[i + 1] === undefined)
        throw new PostRestoreRefusal(
          '--replay-from requires a value (the frozen database file)'
        );
      out.replayFrom = rest[i + 1];
    } else if (rest[i] === '--allow-unrelated-lineage') {
      // DANGEROUS: skips the ancestry check; ids may name different people.
      out.allowUnrelatedLineage = true;
      i -= 1; // flag takes no value
    } else if (rest[i] === '--after-audit-id') {
      // NaN would bind as NULL and silently replay nothing.
      if (
        !/^\d+$/.test(rest[i + 1] ?? '') ||
        !Number.isSafeInteger(Number(rest[i + 1]))
      )
        throw new PostRestoreRefusal(
          '--after-audit-id must be a non-negative integer'
        );
      out.afterAuditId = Number(rest[i + 1]);
    } else throw new PostRestoreRefusal(`unknown argument ${rest[i]}`);
  }
  if ((out.replayFrom === undefined) !== (out.afterAuditId === undefined))
    throw new PostRestoreRefusal(
      '--replay-from and --after-audit-id go together'
    );
  return out;
}

/**
 * How the replay's two clients are opened: one connection, int8 as BigInt
 * (ExactPostgres), and no notice printed, so stdout carries the report alone.
 */
const EXACT_CLIENT_OPTIONS = {
  max: 1,
  types: { bigint: postgres.BigInt },
  onnotice: () => undefined,
} as const;

/**
 * The frozen pre-restore database, opened read only:
 * `default_transaction_read_only` is a startup parameter of the connection,
 * so no statement sent through this client can write. The caller checks the
 * server reports it as `on`.
 */
export function openFrozenClient(url: string): ExactPostgres {
  // Sent as the startup parameter `default_transaction_read_only=true`.
  return postgres(url, {
    ...EXACT_CLIENT_OPTIONS,
    connection: { default_transaction_read_only: true },
  });
}

/**
 * The text an error prints as: the one place an error's own text is used.
 * A refusal of this tool (PostRestoreRefusal: fixed words and ids) prints as
 * it is. A postgres.js error, or a Node error (it has a `code`), prints as one
 * fixed sentence with its SQLSTATE code and constraint name alone: its
 * message, detail and where clauses can quote a row value, and a connection
 * error names the host. Any other error prints as one fixed sentence that
 * carries nothing of it: postgres.js throws such an error while a client is
 * constructed (for a URL parameter it refuses, quoting the value).
 * Exported for the restore drill, which calls the replay as a library does.
 */
export function printable(error: unknown): string {
  if (error instanceof PostRestoreRefusal) return error.message;
  const { code, constraint_name } = (error ?? {}) as {
    code?: unknown;
    constraint_name?: unknown;
  };
  if (typeof code !== 'string')
    return 'post-restore: an unexpected error occurred; its text is not printed because it may quote a connection string or a row value.';
  const state = /^[A-Z0-9_]{1,63}$/.test(code) ? code : 'unknown';
  const constraint =
    typeof constraint_name === 'string' &&
    /^[A-Za-z0-9_]{1,63}$/.test(constraint_name)
      ? ` (${constraint_name})`
      : '';
  return `post-restore: a database error occurred (${state}${constraint}).`;
}

/**
 * The `postgres` profile. With a replay asked for, the frozen database is
 * opened read only; then comes the credential purge (committed), then the
 * replay. Nothing is written before the proofs, and with a replay asked for
 * the purge runs inside the two transactions its proofs protect (the frozen
 * transaction, and the restored one that writes): the frozen database must
 * be neither a standby nor a replication subscriber, the restored one a
 * primary, and the two two databases (assertDistinctDatabases). A refusal
 * there, the same database by another spelling included, purges nothing at
 * all; the replay then proves the same again, inside its own transactions,
 * before it writes. Without a replay the purge runs on its own. A failure
 * after the purge has purged the credentials and changed no account row. No
 * error leaves this function as it came, only as a PostRestoreRefusal whose
 * text is printable()'s, and both clients are ended whatever happens.
 */
async function mainPostgres(args: PostgresArgs): Promise<void> {
  // Every argument and environment check comes before any connection is
  // opened, and none of these values is ever printed.
  const url = process.env.DATABASE_URL;
  if (!url || !IS_POSTGRES_URL.test(url))
    throw new PostRestoreRefusal('DATABASE_URL must be a postgresql:// URL');
  const replayArgs = args.replay ? args : undefined;
  let frozenUrl: string | undefined;
  if (replayArgs) {
    frozenUrl = process.env.POST_RESTORE_FROZEN_DATABASE_URL;
    if (!frozenUrl || !IS_POSTGRES_URL.test(frozenUrl))
      throw new PostRestoreRefusal(
        'POST_RESTORE_FROZEN_DATABASE_URL must be set to a postgresql:// URL in the environment for --replay-from'
      );
  }
  let client: ExactPostgres | undefined;
  let frozen: ExactPostgres | undefined;
  try {
    // Constructing a client can throw (postgres.js refuses some URLs there,
    // quoting the value it refuses): so it is inside this try.
    const restored: ExactPostgres = postgres(url, EXACT_CLIENT_OPTIONS);
    client = restored;
    // Always purge first, and commit it: backup-era sessions, login codes and
    // claim tokens must never survive, even when the replay is refused. With
    // a replay asked for, the proofs and the purge share one transaction on
    // each side, so the backend that answered is the one that writes, and a
    // refused proof rolls the purge back with it.
    let purge: PostRestoreResult;
    if (replayArgs && frozenUrl) {
      frozen = openFrozenClient(frozenUrl);
      const [setting] = await frozen.unsafe<
        {
          default_transaction_read_only: string;
        }[]
      >('SHOW default_transaction_read_only');
      if (setting?.default_transaction_read_only !== 'on')
        throw new PostRestoreRefusal(
          'post-restore: the frozen database connection is not read only, so nothing was replayed'
        );
      purge = await frozen.begin(
        'ISOLATION LEVEL REPEATABLE READ READ ONLY',
        (fx) =>
          restored.begin(async (tx) => {
            await assertSourceNotReplicated(fx);
            await assertWritablePrimary(tx);
            await assertDistinctDatabases(tx, fx);
            return purgePostgres(tx, Date.now());
          })
      );
    } else purge = await applyPostRestorePostgres(restored);
    let replay: ReplayResult | undefined;
    if (replayArgs && frozen) {
      try {
        replay = await replayAccountChangesPostgres(
          frozen,
          restored,
          replayArgs.afterAuditId,
          { allowUnrelatedLineage: replayArgs.allowUnrelatedLineage }
        );
      } catch (error) {
        throw new PostRestoreRefusal(
          `${printable(error)} Sessions, login codes and claim tokens were purged.`
        );
      }
    }
    console.log(json({ purge, replay }));
  } catch (error) {
    throw new PostRestoreRefusal(printable(error));
  } finally {
    // A client whose connection never opened can fail to end: that must not
    // hide the refusal.
    await frozen?.end().catch(() => undefined);
    await client?.end().catch(() => undefined);
  }
}

async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.profile === 'postgres') return mainPostgres(args);
  const db = new Database(args.file, { fileMustExist: true });
  try {
    // Always purge first: backup-era sessions, login codes and claim tokens must
    // never survive, even when the replay is refused. The replay's lineage and
    // identity checks run before any ACCOUNT write.
    const purge = applyPostRestoreSqlite(db);
    let replay: ReplayResult | undefined;
    if (args.replayFrom !== undefined) {
      const frozen = new Database(args.replayFrom, {
        readonly: true,
        fileMustExist: true,
      });
      try {
        replay = replayAccountChanges(frozen, db, args.afterAuditId!, {
          allowUnrelatedLineage: args.allowUnrelatedLineage,
        });
        // The replay may restore credential material: purge sessions again.
        applyPostRestoreSqlite(db);
      } catch (error) {
        throw new PostRestoreRefusal(
          `${error instanceof Error ? error.message : String(error)} Sessions, login codes and claim tokens were purged.`
        );
      } finally {
        frozen.close();
      }
    }
    console.log(json({ purge, replay }));
  } finally {
    db.close();
  }
}

if (process.argv[1]?.endsWith('post-restore.ts')) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  }
}
