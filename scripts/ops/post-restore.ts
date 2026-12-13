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
 * database (replayAccountChanges).
 *
 * CLI (a PostgreSQL URL is never an argument; it is read from DATABASE_URL):
 *   npx tsx scripts/ops/post-restore.ts sqlite <restored-file> [--replay-from <frozen-db> --after-audit-id <n>]
 *   DATABASE_URL=postgresql://... npx tsx scripts/ops/post-restore.ts postgres
 */
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import postgres from 'postgres';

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
  if (!Number.isFinite(now)) throw new Error('post-restore: invalid time');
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

export async function applyPostRestorePostgres(
  client: postgres.Sql,
  nowMs: number = Date.now()
): Promise<PostRestoreResult> {
  const result = {} as PostRestoreResult;
  await client.begin(async (tx) => {
    for (const [key, sql] of statements(nowMs))
      result[key] = (await tx.unsafe(sql)).count;
  });
  return result;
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
  if (mismatched.length > 0)
    throw new Error(
      `post-restore: the frozen database is not a descendant of the restored backup (unrelated lineage): ${[...unanchored, ...mismatched].join('; ')}. No account rows were changed. This is a lineage/audit mismatch: it must not be bypassed. The unrelated-lineage override does not apply here and does not resolve it (docs/OPERATIONS-GOVERNANCE.md 6.5). Identify which before going further.`
    );
  if (unanchored.length > 0)
    throw new Error(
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
    throw new Error(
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
        throw new Error(
          `post-restore: audit entry ${entry.id} (${entry.action}) names a resource id that is not a safe integer (${entry.resource_ids}), so the account it names cannot be read exactly; no account rows were changed.`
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
  if (ambiguous.length > 0)
    throw new Error(
      `post-restore: user ids ${ambiguous.join(', ')} name different accounts in the frozen and restored databases (created_at/community_id differ); no account rows were changed. Resolve by hand (a legitimate community move needs the restored row aligned first).`
    );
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
      throw new Error('post-restore: no collision-free temporary found');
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
      throw new Error('post-restore: no collision-free temporary found');
    };
    for (const [id, slug] of tombstones) {
      const holder = holderOf.get(slug);
      if (holder === undefined) continue;
      if (!tombstones.has(holder))
        throw new Error(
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
  return result;
}

function parseArgs(argv: string[]): {
  profile: 'sqlite' | 'postgres';
  file?: string;
  replayFrom?: string;
  afterAuditId?: number;
  allowUnrelatedLineage?: boolean;
} {
  const [profile, ...rest] = argv;
  if (profile === 'postgres') {
    // The credential must never ride in argv (process list, shell history).
    if (
      rest.some(
        (a) => a.startsWith('--replay-from') || a === '--after-audit-id'
      )
    )
      throw new Error(
        'post-restore: automated account/authority replay is SQLite-only; on PostgreSQL only the credential purge runs. Keep the restored database out of service and follow the manual review checklist in docs/OPERATIONS-GOVERNANCE.md 6.5 (follow-up: "PG post-restore replay").'
      );
    if (rest.length > 0)
      throw new Error(
        'postgres takes no arguments: set DATABASE_URL in the environment'
      );
    return { profile };
  }
  if (profile !== 'sqlite' || !rest[0])
    throw new Error(
      'usage: post-restore.ts sqlite <restored-file> [--replay-from <frozen-db> --after-audit-id <n>] | postgres (DATABASE_URL env)'
    );
  const out: ReturnType<typeof parseArgs> = { profile, file: rest[0] };
  for (let i = 1; i < rest.length; i += 2) {
    if (rest[i] === '--replay-from') out.replayFrom = rest[i + 1];
    else if (rest[i] === '--allow-unrelated-lineage') {
      // DANGEROUS: skips the ancestry check; ids may name different people.
      out.allowUnrelatedLineage = true;
      i -= 1; // flag takes no value
    } else if (rest[i] === '--after-audit-id') {
      // NaN would bind as NULL and silently replay nothing.
      if (
        !/^\d+$/.test(rest[i + 1] ?? '') ||
        !Number.isSafeInteger(Number(rest[i + 1]))
      )
        throw new Error('--after-audit-id must be a non-negative integer');
      out.afterAuditId = Number(rest[i + 1]);
    } else throw new Error(`unknown argument ${rest[i]}`);
  }
  if ((out.replayFrom === undefined) !== (out.afterAuditId === undefined))
    throw new Error('--replay-from and --after-audit-id go together');
  return out;
}

async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.profile === 'postgres') {
    const url = process.env.DATABASE_URL;
    if (!url || !/^postgres(ql)?:\/\//.test(url))
      throw new Error('DATABASE_URL must be a postgresql:// URL');
    const client = postgres(url, { max: 1 });
    try {
      console.log(JSON.stringify(await applyPostRestorePostgres(client)));
    } finally {
      await client.end();
    }
    return;
  }
  const db = new Database(args.file!, { fileMustExist: true });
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
        throw new Error(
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
