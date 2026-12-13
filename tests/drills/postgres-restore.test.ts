/**
 * Restore drill, Node/PostgreSQL profile (#136), and its post-restore account
 * and authority replay (#325).
 *
 * pg_dump (custom format) a migrated, seeded database, pg_restore it into
 * second databases, then compare counts, per-table checksums, ownership
 * invariants and sequences. Runs only when DRILL_POSTGRES_URL names a
 * dedicated test database, ALLOW_POSTGRES_TEST_RESET=true and the pg client
 * tools are on PATH (the CI PostgreSQL 13 job provides all three); otherwise
 * every suite is skipped and the skip reason is in its name.
 *
 * The replay suite restores the same dump into pairs of databases, a frozen
 * working copy (changed after the backup) and the restored copy, and drives
 * scripts/ops/post-restore.ts against them.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import {
  ACCOUNT_AUTHORITY_COLUMNS,
  applyPostRestorePostgres,
  COMMUNITY_AUTHORITY_COLUMNS,
  openFrozenClient,
  printable,
  RECONCILED_TABLES,
  replayAccountChangesPostgres,
} from '../../scripts/ops/post-restore.js';
import { createPostgresClient } from '../../src/db/index.js';
import { tablesFor } from '../../src/db/dialect.js';
import {
  OWNERSHIP_INVARIANTS,
  DRILL_T0,
  digestRows,
  diffSnapshots,
  migrationVersion,
  seedDrillDataset,
  writeDrillReport,
  type DrillDb,
  type DrillIds,
  type Snapshot,
} from './drill-helpers.js';

const url = process.env.DRILL_POSTGRES_URL;
const CLI = path.join(process.cwd(), 'scripts/ops/post-restore.ts');

function skipReason(): string | undefined {
  if (!url) return 'DRILL_POSTGRES_URL is not set';
  if (process.env.ALLOW_POSTGRES_TEST_RESET !== 'true')
    return 'ALLOW_POSTGRES_TEST_RESET is not true';
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!name.includes('test'))
    return `database "${name}" is not a dedicated test database`;
  for (const tool of ['pg_dump', 'pg_restore'])
    if (spawnSync(tool, ['--version']).status !== 0)
      return `${tool} is not on PATH`;
  return undefined;
}

const reason = skipReason();
if (reason) console.warn(`[restore-drill:postgres] skipped: ${reason}`);

async function snapshotPostgres(client: postgres.Sql): Promise<Snapshot> {
  const tables = await client.unsafe(
    "SELECT table_schema AS s, table_name AS t FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema IN ('public', 'drizzle') ORDER BY 1, 2"
  );
  const out: Snapshot = {};
  for (const { s, t } of tables) {
    const rows = await client.unsafe(`SELECT * FROM "${s}"."${t}"`);
    out[`${s}.${t}`] = digestRows(
      rows as unknown as Array<Record<string, unknown>>
    );
  }
  return out;
}

// CI sets DRILL_REQUIRE_POSTGRES=true: missing prerequisites fail the job
// instead of silently skipping the PostgreSQL drill.
if (reason && process.env.DRILL_REQUIRE_POSTGRES === 'true') {
  describe('PostgreSQL restore drill prerequisites (required in CI)', () => {
    it('are present', () => {
      throw new Error(`PostgreSQL restore drill cannot run: ${reason}`);
    });
  });
}

/* --------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------ */

/** A client that reads int8 as BigInt, like the ones the replay is given. */
type ExactClient = postgres.Sql<{ bigint: bigint }>;
const exactClient = (url: string): ExactClient =>
  postgres(url, { max: 1, types: { bigint: postgres.BigInt } });

/** A bare URL: its password travels as PGPASSWORD, never in the arguments. */
function bare(u: URL): string {
  const copy = new URL(u.toString());
  copy.password = '';
  return copy.toString();
}

/**
 * An instant as the UTC wall-clock a `timestamp` column holds, built with the
 * UTC getters: the text `to_char(col, 'YYYY-MM-DD HH24:MI:SS.MS')` prints.
 */
function utcText(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(
    d.getUTCDate()
  )} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(
    d.getUTCSeconds()
  )}.${pad(d.getUTCMilliseconds(), 3)}`;
}

/** Drop both schemas of the dedicated drill database and rebuild it at the migration head with the drill dataset. */
async function migrateAndSeed(client: postgres.Sql): Promise<DrillIds> {
  await client.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE');
  await client.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
  await client.unsafe('CREATE SCHEMA public');
  const orm = drizzle(client);
  await migrate(orm, { migrationsFolder: 'src/db/migrations/postgres' });
  return seedDrillDataset(orm);
}

/** pg_dump/pg_restore must match the server major version: a newer client writes settings an older server rejects (e.g. SET transaction_timeout). */
async function expectMatchingClientVersion(
  source: postgres.Sql,
  toolEnv: NodeJS.ProcessEnv
): Promise<void> {
  const clientMajor = Number(
    /(\d+)/.exec(
      spawnSync('pg_dump', ['--version'], {
        encoding: 'utf8',
        env: toolEnv,
      }).stdout.replace('pg_dump (PostgreSQL) ', '')
    )?.[1]
  );
  const serverMajor = Math.floor(
    Number(
      (await source.unsafe('SHOW server_version_num'))[0]!.server_version_num
    ) / 10000
  );
  expect(
    clientMajor,
    `pg_dump major ${clientMajor} must match server major ${serverMajor}`
  ).toBe(serverMajor);
}

/** pg_dump (custom format) of one database into `file`. */
function dumpDatabase(
  sourceUrl: URL,
  file: string,
  toolEnv: NodeJS.ProcessEnv
): void {
  const dump = spawnSync(
    'pg_dump',
    [
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      `--file=${file}`,
      `--dbname=${bare(sourceUrl)}`,
    ],
    { encoding: 'utf8', env: toolEnv }
  );
  expect(dump.stderr).toBe('');
  expect(dump.status).toBe(0);
}

/** pg_restore of `file` into a named, empty database. */
function restoreDatabase(
  targetUrl: URL,
  file: string,
  toolEnv: NodeJS.ProcessEnv
): void {
  const restore = spawnSync(
    'pg_restore',
    [
      '--no-owner',
      '--no-privileges',
      '--exit-on-error',
      `--dbname=${bare(targetUrl)}`,
      file,
    ],
    { encoding: 'utf8', env: toolEnv }
  );
  expect(restore.stderr).toBe('');
  expect(restore.status).toBe(0);
}

/** An account the way the application stores one (derived identity columns); returns its id. */
async function addUser(
  client: postgres.Sql,
  user: {
    email: string;
    communityId: number | null;
    role?: string;
    username?: string;
    /** Its `created_at`; the server's clock when left out. */
    createdAt?: number;
  }
): Promise<number> {
  const username = user.username ?? user.email.replace('@', '-').split('.')[0];
  const createdAt =
    user.createdAt === undefined ? null : utcText(user.createdAt);
  const rows = await client.unsafe<{ id: number }[]>(
    `INSERT INTO users (email, username, email_normalized, username_normalized, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at)
     VALUES ($1, $2, $1, $2, 'Drill', 'Account', $3, $4, true, 'drill-password-hash', COALESCE($5::timestamp, now()::timestamp), COALESCE($5::timestamp, now()::timestamp))
     RETURNING id`,
    [user.email, username, user.role ?? 'viewer', user.communityId, createdAt]
  );
  return rows[0]!.id;
}

/** An audit entry the way the application records it (content-free); returns its id. */
async function addAudit(
  client: postgres.Sql,
  entry: {
    communityId?: number | null;
    actorId?: number | null;
    action: string;
    resourceType?: string | null;
    resourceIds?: Array<number | string>;
    outcome?: string;
    /** Its `created_at`; the server's clock when left out. */
    createdAtMs?: number;
  }
): Promise<number> {
  const rows = await client.unsafe<{ id: number }[]>(
    `INSERT INTO audit_entries (community_id, actor_id, action, resource_type, resource_ids, outcome, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, COALESCE($7::timestamp, now()::timestamp))
     RETURNING id`,
    [
      entry.communityId ?? null,
      entry.actorId ?? null,
      entry.action,
      entry.resourceType ?? null,
      JSON.stringify(entry.resourceIds ?? []),
      entry.outcome ?? 'success',
      entry.createdAtMs === undefined ? null : utcText(entry.createdAtMs),
    ]
  );
  return rows[0]!.id;
}

/** One column of one user. */
async function userColumn(
  client: postgres.Sql,
  column: string,
  id: number
): Promise<unknown> {
  const rows = await client.unsafe<{ v: unknown }[]>(
    `SELECT ${column} AS v FROM users WHERE id = $1`,
    [id]
  );
  return rows[0]!.v;
}

/** Every row of a table as the server prints it (`row::text`): exact, and read through no client parser. */
async function rowsAsText(
  client: postgres.Sql,
  table: string,
  order: string
): Promise<string[]> {
  const rows = await client.unsafe<{ row: string }[]>(
    `SELECT t::text AS row FROM "${table}" t ORDER BY ${order}`
  );
  return rows.map((r) => r.row);
}

/** The tables a replay writes, each ordered by its primary key. */
const REPLAY_TABLES: Array<[table: string, order: string]> = [
  ['users', 't.id'],
  ['communities', 't.id'],
  ['community_stewards', 't.community_id'],
  ['community_sovereignty_requests', 't.id'],
  ['community_archive_custody', 't.community_id'],
  ['installation_bootstrap', 't.id'],
  ['auth_throttle', 't.key'],
];
const SEQUENCE_TABLES = ['audit_entries', 'claim_tokens'] as const;

/** Every row of the tables a replay writes. */
async function snapshot(
  client: postgres.Sql
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [table, order] of REPLAY_TABLES)
    out[table] = await rowsAsText(client, table, order);
  return out;
}

/** An id sequence's name as PostgreSQL reports it: `schema.name`, plain identifiers. */
const SEQUENCE_NAME = /^[a-z_][a-z0-9_]*[.][a-z_][a-z0-9_]*$/;

interface SequenceState {
  name: string;
  /** Null when the sequence has issued no id yet. */
  lastValue: bigint | null;
  /** Whether `last_value` was issued: false after a RESTART, which stands on it. */
  isCalled: boolean;
}

/**
 * The id sequence of a table, read from the sequence relation itself: its
 * exact state. (`pg_sequences.last_value` reads NULL there too, until the
 * next insert, after a RESTART.)
 */
async function sequenceState(
  client: postgres.Sql,
  table: string
): Promise<SequenceState> {
  const [owner] = await client.unsafe<{ name: string | null }[]>(
    "SELECT pg_get_serial_sequence($1, 'id') AS name",
    [table]
  );
  const name = owner!.name ?? '';
  // The name is a value the server reported: only its plain form is put into
  // SQL text.
  if (!SEQUENCE_NAME.test(name)) throw new Error('unexpected sequence name');
  const [row] = await client.unsafe<
    { last_value: bigint | number | string | null; is_called: boolean }[]
  >(`SELECT last_value, is_called FROM ${name}`);
  const last = row?.last_value ?? null;
  return {
    name,
    lastValue: last === null ? null : BigInt(last),
    isCalled: row?.is_called ?? false,
  };
}

async function sequences(
  client: postgres.Sql
): Promise<Record<string, SequenceState>> {
  const out: Record<string, SequenceState> = {};
  for (const table of SEQUENCE_TABLES)
    out[table] = await sequenceState(client, table);
  return out;
}

/** (id and) the account authority columns of every user, in id order. */
const accountRows = (client: postgres.Sql) =>
  client.unsafe(
    `SELECT id, ${ACCOUNT_AUTHORITY_COLUMNS.join(', ')} FROM users ORDER BY id`
  );

/** (id and) the community authority columns of every community, in id order. */
const communityRows = (client: postgres.Sql) =>
  client.unsafe(
    `SELECT id, ${COMMUNITY_AUTHORITY_COLUMNS.join(', ')} FROM communities ORDER BY id`
  );

/** A pair of databases restored from the same dump. */
interface RestoredPair {
  /** The frozen pre-restore database: changed after the backup. */
  frozen: ExactClient;
  /** The restored copy. */
  restored: ExactClient;
  frozenUrl: string;
  restoredUrl: string;
  /** A Drizzle handle on the frozen copy, for the changes made after the backup. */
  frozenDb: DrillDb;
}

describe.skipIf(Boolean(reason))(
  `PostgreSQL pg_dump/pg_restore drill (#136)${reason ? ` [skipped: ${reason}]` : ''}`,
  () => {
    it('restores identical counts, checksums, invariants and sequences', async () => {
      const sourceUrl = new URL(url!);
      const sourceName = sourceUrl.pathname.replace(/^\//, '');
      const restoreName = `${sourceName}_restore_drill`;
      const restoreUrl = new URL(url!);
      restoreUrl.pathname = `/${restoreName}`;
      // No password in subprocess arguments: it travels as PGPASSWORD.
      const toolEnv = {
        ...process.env,
        PGPASSWORD: decodeURIComponent(sourceUrl.password),
      };

      const source = createPostgresClient(sourceUrl.toString(), { max: 2 });
      let target: postgres.Sql | undefined;
      try {
        await migrateAndSeed(source);
        // drizzle(source) installs string timestamp parsers on its client, so
        // read both sides through fresh, identically configured clients.
        const reader = createPostgresClient(sourceUrl.toString(), { max: 1 });
        const before = await snapshotPostgres(reader);
        await reader.end();

        await expectMatchingClientVersion(source, toolEnv);

        const started = Date.now();
        const dumpFile = path.join(
          mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pg-')),
          'drill.dump'
        );
        dumpDatabase(sourceUrl, dumpFile, toolEnv);

        await source.unsafe(`DROP DATABASE IF EXISTS "${restoreName}"`);
        await source.unsafe(`CREATE DATABASE "${restoreName}"`);
        restoreDatabase(restoreUrl, dumpFile, toolEnv);
        const elapsedMs = Date.now() - started;

        target = createPostgresClient(restoreUrl.toString(), { max: 2 });
        const after = await snapshotPostgres(target);
        expect(diffSnapshots(before, after)).toEqual([]);
        expect(after['public.stories']!.count).toBe(3);
        expect(after['drizzle.__drizzle_migrations']!.count).toBe(
          migrationVersion('postgresql').journalEntries
        );

        for (const [name, query] of Object.entries(OWNERSHIP_INVARIANTS)) {
          expect({ name, violations: await target.unsafe(query) }).toEqual({
            name,
            violations: [],
          });
        }

        // Post-restore step: sessions gone, codes and claim tokens superseded.
        const fixed = await applyPostRestorePostgres(target);
        expect(fixed.sessionsDeleted).toBeGreaterThan(0);
        expect(fixed.loginCodesSuperseded).toBeGreaterThan(0);
        expect(fixed.claimTokensSuperseded).toBeGreaterThan(0);
        expect(
          (await target.unsafe('SELECT count(*)::int AS n FROM sessions'))[0]!.n
        ).toBe(0);
        expect(
          (
            await target.unsafe(
              'SELECT count(*)::int AS n FROM login_codes WHERE superseded_at IS NULL'
            )
          )[0]!.n
        ).toBe(0);

        // Sequences come back with the data: the next community id is fresh.
        const [{ n }] = await target.unsafe(
          'SELECT count(*)::int AS n FROM communities'
        );
        const [row] = await target.unsafe(
          "INSERT INTO communities (name, slug, locale) VALUES ('Next', 'next', 'en') RETURNING id"
        );
        expect(row!.id).toBeGreaterThan(n);

        writeDrillReport(
          'postgres',
          {
            backup: 'pg_dump --format=custom / pg_restore',
            schema: migrationVersion('postgresql'),
            serverVersion: (await source.unsafe('SHOW server_version'))[0]!
              .server_version,
            tables: after,
            timingsMs: { dumpAndRestore: elapsedMs },
          },
          [decodeURIComponent(sourceUrl.password)]
        );
      } finally {
        await target?.end();
        await source.unsafe(`DROP DATABASE IF EXISTS "${restoreName}"`);
        await source.end();
      }
    }, 120_000);
  }
);

describe.skipIf(Boolean(reason))(
  `PostgreSQL post-restore replay (#325)${reason ? ` [skipped: ${reason}]` : ''}`,
  () => {
    /** The backup: one dump, restored into a fresh pair for every case. */
    let dumpFile = '';
    let sourceUrl!: URL;
    let sourceName = '';
    let toolEnv: NodeJS.ProcessEnv = {};
    /** Connected to the drill database itself: it creates and drops the databases of every pair. */
    let admin!: postgres.Sql;
    let ids!: DrillIds;
    /** The backup's highest audit id: a replay starts after it. */
    let marker = 0;
    // Rows of the backup that the changes made after it need.
    let doomed = 0; // an account deleted after the backup; the oldest one
    let holder = 0; // an account never changed: the newest one
    let superAdmin = 0; // the null-community super admin the deprovision writer requires
    let claimable = 0; // an empty, unclaimed community
    let seededToken = 0; // the claim token the dataset seeds
    // Communities of the backup for the tombstone slug cases: at backup time
    // FIRST holds the tombstone slug SECOND receives once deprovisioned, and
    // KEEPER the one TOMBSTONED receives.
    let second = 0; // slug 'drill-second'
    let first = 0; // slug 'deprovisioned-<second>'
    let tombstoned = 0; // slug 'drill-tombstoned'
    let keeper = 0; // slug 'deprovisioned-<tombstoned>'
    /** The databases to drop when the suite is done, and the clients still open. */
    const created: string[] = [];
    let open: postgres.Sql[] = [];

    beforeAll(async () => {
      sourceUrl = new URL(url!);
      sourceName = sourceUrl.pathname.replace(/^\//, '');
      toolEnv = {
        ...process.env,
        PGPASSWORD: decodeURIComponent(sourceUrl.password),
      };
      admin = exactClient(sourceUrl.toString());
      ids = await migrateAndSeed(admin);
      const t0 = DRILL_T0.getTime();
      const now = Date.now();
      await admin.begin(async (tx) => {
        // Authority and credential fixtures present at backup time, as the
        // SQLite drill seeds them.
        await tx.unsafe(
          'INSERT INTO community_stewards (community_id, user_id, designated_by, designated_at, updated_at) VALUES ($1, $2, $3, $4, $4)',
          [ids.alpha, ids.viewerAlpha, ids.adminAlpha, now]
        );
        await tx.unsafe(
          "INSERT INTO community_sovereignty_requests (id, community_id, kind, state, initiated_by, initiated_by_role, requested_at, notice_ends_at, updated_at) VALUES ('req-1', $1, 'withdrawal', 'notice', $2, 'admin', $3, $4, $3)",
          [ids.alpha, ids.adminAlpha, now, now + 86_400_000]
        );
        await tx.unsafe(
          "INSERT INTO community_archive_custody (community_id, custodian_type, custodian_user_id, status, retention_until, created_at, updated_at) VALUES ($1, 'steward', $2, 'held', $3, $4, $4)",
          [ids.alpha, ids.viewerAlpha, now + 86_400_000, now]
        );
        await tx.unsafe(
          "INSERT INTO installation_bootstrap (id, setup_id, community_id, admin_user_id, completed_at) VALUES (1, 'setup-1', $1, $2, $3)",
          [ids.alpha, ids.adminAlpha, now]
        );
        await tx.unsafe(
          "INSERT INTO auth_throttle (key, kind, community_id, failures, window_started_at, blocked_until) VALUES ('drill-throttle', 'ip', NULL, 9, $1, $2)",
          [now, now + 3_600_000]
        );
        doomed = await addUser(tx, {
          email: 'doomed@alpha.drill.test',
          communityId: ids.alpha,
          createdAt: t0 - 3_600_000,
        });
        holder = await addUser(tx, {
          email: 'holder@alpha.drill.test',
          communityId: ids.alpha,
          createdAt: t0 + 3_600_000,
        });
        superAdmin = await addUser(tx, {
          email: 'drill-super@drill.test',
          communityId: null,
          role: 'super_admin',
          createdAt: t0,
        });
        const community = await tx.unsafe<{ id: number }[]>(
          "INSERT INTO communities (name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES ('claimme', 'claimme', 'en', false, true, $1::timestamp, $1::timestamp) RETURNING id",
          [utcText(t0)]
        );
        claimable = community[0]!.id;
        const drillCommunity = async (slug: string) =>
          (
            await tx.unsafe<{ id: number }[]>(
              "INSERT INTO communities (name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES ($1, $2, 'en', false, true, $3::timestamp, $3::timestamp) RETURNING id",
              [slug, slug, utcText(t0)]
            )
          )[0]!.id;
        second = await drillCommunity('drill-second');
        first = await drillCommunity(`deprovisioned-${second}`);
        tombstoned = await drillCommunity('drill-tombstoned');
        keeper = await drillCommunity(`deprovisioned-${tombstoned}`);
        const token = await tx.unsafe<{ id: number }[]>(
          'SELECT id FROM claim_tokens'
        );
        seededToken = token[0]!.id;
        // The backup's own audit history: what anchors the lineage of a restored copy.
        await addAudit(tx, {
          communityId: ids.alpha,
          actorId: ids.editorAlpha,
          action: 'auth.login',
          resourceType: 'auth',
          resourceIds: [ids.editorAlpha],
        });
        await addAudit(tx, {
          communityId: ids.alpha,
          actorId: ids.adminAlpha,
          action: 'user.session.revoke',
          resourceType: 'user',
          resourceIds: [ids.viewerAlpha],
        });
        const newest = await tx.unsafe<{ max: number }[]>(
          'SELECT coalesce(max(id), 0) AS max FROM audit_entries'
        );
        marker = newest[0]!.max;
      });
      await expectMatchingClientVersion(admin, toolEnv);
      dumpFile = path.join(
        mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pg-replay-')),
        'replay.dump'
      );
      dumpDatabase(sourceUrl, dumpFile, toolEnv);
    }, 120_000);

    afterEach(async () => {
      await Promise.all(open.map((client) => client.end()));
      open = [];
    });

    afterAll(async () => {
      await Promise.all(open.map((client) => client.end()));
      for (const database of created)
        await admin?.unsafe(`DROP DATABASE IF EXISTS "${database}"`);
      await admin?.end();
    }, 120_000);

    /**
     * The backup restored into two fresh databases: the frozen working copy
     * and the restored copy. Only the frozen copy is changed afterwards, so
     * every case starts from the same backup. With `purge`, the restored copy
     * has had the credential purge, which the runbook has run first.
     */
    async function restorePair(
      label: string,
      { purge = false }: { purge?: boolean } = {}
    ): Promise<RestoredPair> {
      const connect = async (side: 'frozen' | 'restored') => {
        const database = `${sourceName}_rp_${label}_${side}`;
        expect(
          database.length,
          'a database name fits 63 characters'
        ).toBeLessThan(64);
        const target = new URL(sourceUrl.toString());
        target.pathname = `/${database}`;
        await admin.unsafe(`DROP DATABASE IF EXISTS "${database}"`);
        await admin.unsafe(`CREATE DATABASE "${database}"`);
        created.push(database);
        restoreDatabase(target, dumpFile, toolEnv);
        const client = exactClient(target.toString());
        open.push(client);
        return { client, url: target.toString() };
      };
      const frozen = await connect('frozen');
      const restored = await connect('restored');
      if (purge) await applyPostRestorePostgres(restored.client);
      return {
        frozen: frozen.client,
        restored: restored.client,
        frozenUrl: frozen.url,
        restoredUrl: restored.url,
        frozenDb: drizzle(frozen.client),
      };
    }

    /**
     * What happens in the frozen database after the backup: the viewer is
     * disabled with a successful `user.update` entry, the administrator's
     * password hash changes with no audit entry, the editor and the viewer
     * swap their username and email, an account is created whose email a
     * restored account still holds (the schema lets an email be shared across
     * communities), and another account is deleted. Returns the new account.
     */
    async function afterTheBackup(
      pair: Pick<RestoredPair, 'frozen' | 'frozenDb'>
    ): Promise<number> {
      const { frozen, frozenDb } = pair;
      const users = tablesFor(frozenDb).users;
      await frozenDb
        .update(users)
        .set({ isActive: false })
        .where(eq(users.id, ids.viewerAlpha));
      await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'user.update',
        resourceType: 'user',
        resourceIds: [ids.viewerAlpha],
      });
      await frozenDb
        .update(users)
        .set({ passwordHash: 'changed-after-the-backup' })
        .where(eq(users.id, ids.adminAlpha));
      const identifiers =
        'UPDATE users SET username = $1, username_normalized = $1, email = $2, email_normalized = $2 WHERE id = $3';
      const editor = await frozen.unsafe(
        'SELECT username, email FROM users WHERE id = $1',
        [ids.editorAlpha]
      );
      const viewer = await frozen.unsafe(
        'SELECT username, email FROM users WHERE id = $1',
        [ids.viewerAlpha]
      );
      await frozen.begin(async (tx) => {
        await tx.unsafe(identifiers, [
          'swap-temp',
          'swap-temp@drill.test',
          ids.editorAlpha,
        ]);
        await tx.unsafe(identifiers, [
          editor[0].username,
          editor[0].email,
          ids.viewerAlpha,
        ]);
        await tx.unsafe(identifiers, [
          viewer[0].username,
          viewer[0].email,
          ids.editorAlpha,
        ]);
      });
      const late = await addUser(frozen, {
        email: 'holder@alpha.drill.test',
        username: 'late-in-beta',
        communityId: ids.beta,
      });
      await frozen.unsafe('DELETE FROM users WHERE id = $1', [doomed]);
      return late;
    }

    /**
     * Runs the replay and returns the message it refused with: as the tool
     * wrote it or, given `print`, as the command line would print it (a
     * database error becomes one sentence).
     */
    async function refusalOf(
      run: () => Promise<unknown>,
      print: (error: unknown) => string = (error) =>
        error instanceof Error ? error.message : String(error)
    ): Promise<string> {
      return run().then(
        () => {
          throw new Error('expected the replay to be refused');
        },
        (error: unknown) => print(error)
      );
    }

    /**
     * The operator's step for an account the backup has no row for: re-create
     * it in the restored database from the frozen one, with its id. Every
     * column travels as text and is cast back to its own type, so no integer
     * or instant is rounded on the way.
     */
    async function copyUser(
      from: postgres.Sql,
      to: postgres.Sql,
      id: number
    ): Promise<void> {
      const columns = await from.unsafe<
        {
          column_name: string;
          data_type: string;
        }[]
      >(
        "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' ORDER BY ordinal_position"
      );
      const names = columns.map((c) => `"${c.column_name}"`);
      const [row] = await from.unsafe(
        `SELECT ${names.map((c) => `${c}::text`).join(', ')} FROM users WHERE id = $1`,
        [id]
      );
      await to.unsafe(
        `INSERT INTO users (${names.join(', ')}) VALUES (${columns
          .map((c, i) => `$${i + 1}::${c.data_type}`)
          .join(', ')})`,
        columns.map((c) => row![c.column_name])
      );
    }

    /**
     * The marks deprovisionCommunityAtomically (admin.repository.ts) leaves
     * on a community of the frozen database: deactivated and stamped, renamed
     * to its tombstone slug, with the system entry recorded at that instant.
     */
    async function deprovisionInFrozen(
      frozen: postgres.Sql,
      id: number
    ): Promise<void> {
      const atMs = Date.now();
      await frozen.unsafe(
        'UPDATE communities SET is_active = false, deprovisioned_at = $1, slug = $2 WHERE id = $3',
        [atMs, `deprovisioned-${id}`, id]
      );
      await addAudit(frozen, {
        actorId: superAdmin,
        action: 'system.community.deprovision',
        resourceType: 'system',
        resourceIds: [id],
        createdAtMs: atMs,
      });
    }

    /** (id, slug) of the given communities, in id order. */
    const slugsOf = (client: postgres.Sql, ...communityIds: number[]) =>
      client.unsafe<{ id: number; slug: string }[]>(
        'SELECT id, slug FROM communities WHERE id = ANY($1::int[]) ORDER BY id',
        [communityIds]
      );

    it('replays audited and unaudited account changes, swaps identifiers, and reports accounts created or deleted after the backup', async () => {
      const { frozen, restored, frozenDb } = await restorePair('accounts', {
        purge: true,
      });
      const late = await afterTheBackup({ frozen, frozenDb });
      const before = await rowsAsText(restored, 'users', 't.id');
      const result = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(result.lineage).toBe('verified');
      expect(result.replayed).toHaveLength(3);
      expect(result.replayed).toEqual(
        expect.arrayContaining([
          ids.viewerAlpha,
          ids.adminAlpha,
          ids.editorAlpha,
        ])
      );
      expect(result.missing).toEqual([late]);
      expect(result.removed).toEqual([doomed]);
      expect(result.conflicts).toEqual([
        { id: late, column: 'email', heldBy: holder },
        { id: late, column: 'email_normalized', heldBy: holder },
      ]);

      // Every account the backup holds carries its frozen authority columns,
      // the three replayed ones included.
      const inRestored = new Map(
        (await accountRows(restored)).map((row) => [row.id, row])
      );
      const inFrozen = new Map(
        (await accountRows(frozen)).map((row) => [row.id, row])
      );
      for (const id of [
        ids.adminAlpha,
        ids.editorAlpha,
        ids.viewerAlpha,
        ids.adminBeta,
        holder,
        superAdmin,
      ])
        expect(inRestored.get(id), `user ${id}`).toEqual(inFrozen.get(id));
      expect(inRestored.has(late)).toBe(false);
      expect(inRestored.get(ids.viewerAlpha)!.is_active).toBe(false);
      expect(inRestored.get(ids.adminAlpha)!.password_hash).toBe(
        'changed-after-the-backup'
      );
      expect(inRestored.get(ids.editorAlpha)!.email).toBe(
        'viewer@alpha.drill.test'
      );
      expect(inRestored.get(ids.viewerAlpha)!.email).toBe(
        'editor@alpha.drill.test'
      );
      // The account deleted after the backup came back inactive, its identifiers released.
      const dead = inRestored.get(doomed)!;
      expect(dead.is_active).toBe(false);
      expect(dead.username).toMatch(/^restore-removed /);
      // An account nothing touched is not written at all.
      expect(result.replayed).not.toContain(holder);
      const after = await rowsAsText(restored, 'users', 't.id');
      const rowOf = (rows: string[], id: number) =>
        rows.find((row) => row.startsWith(`(${id},`));
      expect(rowOf(after, holder)).toBe(rowOf(before, holder));

      // A rerun, the operator's next step once a missing account is
      // re-created by hand, still verifies the lineage and reports the same.
      const again = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(again.lineage).toBe('verified');
      expect(again.missing).toEqual([late]);
      expect(again.conflicts).toEqual(result.conflicts);
    }, 120_000);

    it('refuses a frozen database that is not a descendant of the restored backup, changing nothing', async () => {
      const cases: Array<{
        label: string;
        diverge: (frozen: postgres.Sql) => Promise<unknown>;
        reason: RegExp;
        /** A mismatch, which the unrelated-lineage override never resolves. */
        mismatch: boolean;
      }> = [
        {
          label: 'newest_audit',
          diverge: (frozen) =>
            frozen.unsafe(
              "UPDATE audit_entries SET outcome = 'failure' WHERE id = (SELECT max(id) FROM audit_entries)"
            ),
          reason: new RegExp(
            `newest restored audit entry ${marker} is absent or different in the frozen database`
          ),
          mismatch: true,
        },
        {
          label: 'newest_user',
          diverge: (frozen) =>
            frozen.unsafe(
              "UPDATE users SET created_at = created_at + interval '1 second' WHERE id = (SELECT id FROM users ORDER BY created_at DESC, id DESC LIMIT 1)"
            ),
          reason:
            /newest restored user \d+ \(id, created_at\) differs in the frozen database/,
          mismatch: true,
        },
        {
          label: 'community_slug',
          diverge: (frozen) =>
            frozen.unsafe(
              "UPDATE communities SET slug = 'renamed' WHERE id = $1",
              [ids.alpha]
            ),
          reason: new RegExp(
            `community ${ids.alpha} \\(id, slug, created_at\\) differs in the frozen database`
          ),
          mismatch: true,
        },
        {
          label: 'reused_id',
          diverge: (frozen) =>
            frozen.unsafe(
              "UPDATE users SET created_at = created_at + interval '1 second' WHERE id = $1",
              [ids.viewerAlpha]
            ),
          reason:
            /user ids \d+ name different accounts in the frozen and restored databases/,
          mismatch: false,
        },
      ];
      for (const c of cases) {
        const { frozen, restored } = await restorePair(c.label, {
          purge: true,
        });
        await c.diverge(frozen);
        const before = await snapshot(restored);
        const message = await refusalOf(() =>
          replayAccountChangesPostgres(frozen, restored, marker)
        );
        expect(message, c.label).toMatch(c.reason);
        expect(message, c.label).toMatch(/no account rows were changed/i);
        expect(message, c.label).not.toContain('--allow-unrelated-lineage');
        expect(
          message.includes('lineage/audit mismatch: it must not be bypassed'),
          c.label
        ).toBe(c.mismatch);
        expect(await snapshot(restored), c.label).toEqual(before);
      }
    }, 120_000);

    it('verifies a true ancestor, and names the override only for a backup it cannot anchor', async () => {
      const ancestor = await restorePair('ancestor', { purge: true });
      const verified = await replayAccountChangesPostgres(
        ancestor.frozen,
        ancestor.restored,
        marker
      );
      expect(verified.lineage).toBe('verified');
      expect(verified.replayed).toEqual([]);
      expect(verified.missing).toEqual([]);
      expect(verified.removed).toEqual([]);
      expect(verified.communitiesUpdated).toEqual([]);
      // The authority tables are replaced with the backup's own rows.
      expect(verified.reconciled.community_stewards).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(verified.reconciled.community_sovereignty_requests).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(verified.reconciled.community_archive_custody).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(verified.reconciled.installation_bootstrap).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(verified.reconciled.auth_throttle).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 0,
      });

      // A restored copy with no audit rows cannot be anchored: the refusal
      // names the override, and the override then skips the check.
      const unanchored = await restorePair('unanchored', { purge: true });
      await unanchored.restored.unsafe('DELETE FROM audit_entries');
      const message = await refusalOf(() =>
        replayAccountChangesPostgres(
          unanchored.frozen,
          unanchored.restored,
          marker
        )
      );
      expect(message).toContain('restored database has no audit entries');
      expect(message).toContain('No account rows were changed');
      expect(message).toContain('--allow-unrelated-lineage');
      expect(message).not.toContain('lineage/audit mismatch');
      const skipped = await replayAccountChangesPostgres(
        unanchored.frozen,
        unanchored.restored,
        marker,
        { allowUnrelatedLineage: true }
      );
      expect(skipped.lineage).toBe('skipped');
    }, 120_000);

    it('replaces the authority tables and the community flags, skipping and nulling references to accounts and communities created after the backup', async () => {
      const { frozen, restored } = await restorePair('authority', {
        purge: true,
      });
      // After the backup, in the frozen database:
      const now = Date.now();
      // A steward is removed.
      await frozen.unsafe(
        'DELETE FROM community_stewards WHERE community_id = $1',
        [ids.alpha]
      );
      // A pending request is initiated by an account created since.
      const lateAdmin = await addUser(frozen, {
        email: 'late-admin@alpha.drill.test',
        communityId: ids.alpha,
        role: 'admin',
      });
      await frozen.unsafe(
        "INSERT INTO community_sovereignty_requests (id, community_id, kind, state, initiated_by, initiated_by_role, requested_at, updated_at) VALUES ('req-actor', $1, 'withdrawal', 'requested', $2, 'admin', $3, $3)",
        [ids.alpha, lateAdmin, now]
      );
      // A community is created since, with its own steward, custody and
      // throttle rows.
      const community = await frozen.unsafe<{ id: number }[]>(
        "INSERT INTO communities (name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES ('Late', 'late-community', 'en', false, true, now(), now()) RETURNING id"
      );
      const lateCommunity = community[0]!.id;
      await frozen.unsafe(
        'INSERT INTO community_stewards (community_id, user_id, designated_by, designated_at, updated_at) VALUES ($1, $2, $3, $4, $4)',
        [lateCommunity, ids.viewerAlpha, ids.adminAlpha, now]
      );
      await frozen.unsafe(
        "INSERT INTO community_archive_custody (community_id, custodian_type, custodian_user_id, status, retention_until, created_at, updated_at) VALUES ($1, 'steward', $2, 'held', $3, $4, $4)",
        [lateCommunity, ids.viewerAlpha, now + 86_400_000, now]
      );
      await frozen.unsafe(
        "INSERT INTO auth_throttle (key, kind, community_id, failures, window_started_at) VALUES ('late-throttle', 'account', $1, 1, $2)",
        [lateCommunity, now]
      );
      // Rows of the backup now name the account created since.
      await frozen.unsafe(
        'UPDATE community_archive_custody SET custodian_user_id = $1 WHERE community_id = $2',
        [lateAdmin, ids.alpha]
      );
      await frozen.unsafe(
        'UPDATE installation_bootstrap SET admin_user_id = $1 WHERE id = 1',
        [lateAdmin]
      );
      // And one community's flags are flipped.
      await frozen.unsafe(
        'UPDATE communities SET is_active = false, beta = true WHERE id = $1',
        [ids.beta]
      );

      const result = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(result.lineage).toBe('verified');
      expect(result.missing).toEqual([lateAdmin]);
      expect(result.reconciled).toEqual({
        community_stewards: { copied: 0, skipped: 1, actorsNulled: 0 },
        community_sovereignty_requests: {
          copied: 2,
          skipped: 0,
          actorsNulled: 1,
        },
        community_archive_custody: { copied: 1, skipped: 1, actorsNulled: 1 },
        installation_bootstrap: { copied: 1, skipped: 0, actorsNulled: 1 },
        auth_throttle: { copied: 1, skipped: 1, actorsNulled: 0 },
        claim_tokens: { copied: 0, skipped: 0, actorsNulled: 0 },
        claim_audit: { copied: 0, skipped: 0, actorsNulled: 0 },
      });
      // The removed steward has lost withdrawal/erasure authority again.
      expect(
        await restored.unsafe(
          'SELECT count(*)::int AS n FROM community_stewards'
        )
      ).toEqual([{ n: 0 }]);
      // The pending request survives, without the reference to the account the restored copy lacks.
      expect(
        await restored.unsafe(
          'SELECT id, state, initiated_by FROM community_sovereignty_requests ORDER BY id'
        )
      ).toEqual([
        { id: 'req-1', state: 'notice', initiated_by: ids.adminAlpha },
        { id: 'req-actor', state: 'requested', initiated_by: null },
      ]);
      expect(
        await restored.unsafe(
          'SELECT custodian_user_id FROM community_archive_custody WHERE community_id = $1',
          [ids.alpha]
        )
      ).toEqual([{ custodian_user_id: null }]);
      expect(
        await restored.unsafe(
          'SELECT admin_user_id FROM installation_bootstrap'
        )
      ).toEqual([{ admin_user_id: null }]);
      expect(
        (
          await restored.unsafe('SELECT key FROM auth_throttle ORDER BY key')
        ).map((row) => row.key)
      ).toEqual(['drill-throttle']);
      // The community flags are the frozen ones, for every community the backup holds.
      expect(result.communitiesUpdated).toEqual([ids.beta]);
      expect(await communityRows(restored)).toEqual(
        (await communityRows(frozen)).filter((row) => row.id !== lateCommunity)
      );
    }, 120_000);

    it('copies the claim evidence of a community claimed after the backup and moves the sequences past the copied ids', async () => {
      const { frozen, restored } = await restorePair('claim', { purge: true });
      // After the backup the seeded token is consumed, and a second token is
      // issued and consumed.
      const now = Date.now();
      await frozen.unsafe(
        'UPDATE claim_tokens SET consumed_at = $1, consumed_by = $2 WHERE id = $3',
        [now, ids.adminAlpha, seededToken]
      );
      const firstAudit = await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [seededToken, ids.adminAlpha],
      });
      const issued = await frozen.unsafe<{ id: number }[]>(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at, consumed_at, consumed_by) VALUES ($1, 'drill-second-claim-hash', $2, $3, $4, $5, $6) RETURNING id",
        [
          ids.beta,
          ids.adminBeta,
          now - 1000,
          now + 3_600_000,
          now,
          ids.adminBeta,
        ]
      );
      const secondToken = issued[0]!.id;
      const secondAudit = await addAudit(frozen, {
        communityId: ids.beta,
        actorId: ids.adminBeta,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [secondToken, ids.adminBeta],
      });
      // pg_restore brings the sequences back with the data: each has issued
      // its last id.
      expect(await sequences(restored)).toEqual({
        audit_entries: {
          name: expect.any(String),
          lastValue: BigInt(marker),
          isCalled: true,
        },
        claim_tokens: {
          name: expect.any(String),
          lastValue: BigInt(seededToken),
          isCalled: true,
        },
      });

      const result = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(result.lineage).toBe('verified');
      expect(result.reconciled.claim_tokens).toEqual({
        copied: 2,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(result.reconciled.claim_audit).toEqual({
        copied: 2,
        skipped: 0,
        actorsNulled: 0,
      });
      // The restored copy holds the consumed tokens and the claim entries.
      const tokens = (client: postgres.Sql) =>
        client.unsafe(
          'SELECT id, community_id, consumed_at, consumed_by, superseded_at FROM claim_tokens ORDER BY id'
        );
      expect(await tokens(restored)).toEqual(await tokens(frozen));
      const claims = (client: postgres.Sql) =>
        client.unsafe(
          "SELECT id, community_id, actor_id, resource_ids::text AS resource_ids, outcome FROM audit_entries WHERE action = 'claim_token.consume' AND outcome = 'success' ORDER BY id"
        );
      expect(await claims(restored)).toEqual(await claims(frozen));
      // Both sequences stand on the id their next plain INSERT takes, one past
      // the copied ids. A RESTART leaves `is_called` false: the next id is
      // `last_value` itself.
      expect(await sequences(restored)).toEqual({
        audit_entries: {
          name: expect.any(String),
          lastValue: BigInt(secondAudit) + 1n,
          isCalled: false,
        },
        claim_tokens: {
          name: expect.any(String),
          lastValue: BigInt(secondToken) + 1n,
          isCalled: false,
        },
      });
      const nextAudit = await restored.unsafe<{ id: number }[]>(
        "INSERT INTO audit_entries (action, outcome) VALUES ('drill.after.replay', 'success') RETURNING id"
      );
      expect(nextAudit[0]!.id).toBe(secondAudit + 1);
      const at = Date.now();
      const nextToken = await restored.unsafe<{ id: number }[]>(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at) VALUES ($1, 'drill-token-after-replay', $2, $3, $4) RETURNING id",
        [ids.alpha, ids.adminAlpha, at, at + 3_600_000]
      );
      expect(nextToken[0]!.id).toBe(secondToken + 1);
    }, 120_000);

    it('moves an id sequence the restored database has never used', async () => {
      const { frozen, restored } = await restorePair('fresh_sequence', {
        purge: true,
      });
      // A sequence the application has issued nothing from since the backup
      // was taken: it stands on its start value, which no INSERT has taken.
      const { name } = await sequenceState(restored, 'audit_entries');
      await restored.unsafe('SELECT setval($1, $2, false)', [name, 1]);
      expect(await sequenceState(restored, 'audit_entries')).toEqual({
        name,
        lastValue: 1n,
        isCalled: false,
      });
      const now = Date.now();
      await frozen.unsafe(
        'UPDATE claim_tokens SET consumed_at = $1, consumed_by = $2 WHERE id = $3',
        [now, ids.adminAlpha, seededToken]
      );
      const claimAudit = await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [seededToken, ids.adminAlpha],
      });
      await replayAccountChangesPostgres(frozen, restored, marker);
      // Moved past the copied id, and still standing on the id the next
      // plain INSERT takes.
      expect(await sequenceState(restored, 'audit_entries')).toEqual({
        name,
        lastValue: BigInt(claimAudit) + 1n,
        isCalled: false,
      });
      const next = await restored.unsafe<{ id: number }[]>(
        "INSERT INTO audit_entries (action, outcome) VALUES ('drill.after.replay', 'success') RETURNING id"
      );
      expect(next[0]!.id).toBe(claimAudit + 1);
    }, 120_000);

    it('copies the tombstone slug of a community deprovisioned after the backup in a process that is not on UTC', async () => {
      const { frozen, restored } = await restorePair('tombstone', {
        purge: true,
      });
      // After the backup, in the frozen database, the marks
      // deprovisionCommunityAtomically (admin.repository.ts) leaves: the
      // community is deactivated and stamped, renamed to its tombstone slug,
      // and a system entry is recorded at the same instant.
      const atMs = Date.now();
      await frozen.unsafe(
        'UPDATE communities SET is_active = false, deprovisioned_at = $1, slug = $2 WHERE id = $3',
        [atMs, `deprovisioned-${claimable}`, claimable]
      );
      await addAudit(frozen, {
        actorId: superAdmin,
        action: 'system.community.deprovision',
        resourceType: 'system',
        resourceIds: [claimable],
        createdAtMs: atMs,
      });
      // A claim after the backup as well: its entry is one the replay copies.
      const now = Date.now();
      await frozen.unsafe(
        'UPDATE claim_tokens SET consumed_at = $1, consumed_by = $2 WHERE id = $3',
        [now, ids.adminAlpha, seededToken]
      );
      const claimAudit = await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [seededToken, ids.adminAlpha],
        createdAtMs: atMs + 1000,
      });
      // The restored session is three hours off UTC too: an instant that
      // travelled as a Date would shift on the way in.
      await restored.unsafe("SET TimeZone = 'America/Sao_Paulo'");

      const saved = process.env.TZ;
      process.env.TZ = 'America/Sao_Paulo';
      let result: Awaited<ReturnType<typeof replayAccountChangesPostgres>>;
      try {
        result = await replayAccountChangesPostgres(frozen, restored, marker);
      } finally {
        if (saved === undefined) delete process.env.TZ;
        else process.env.TZ = saved;
      }
      expect(result.lineage).toBe('verified');
      expect(result.communitiesUpdated).toEqual([claimable]);
      const community = (client: postgres.Sql) =>
        client.unsafe(
          'SELECT slug, is_active, deprovisioned_at FROM communities WHERE id = $1',
          [claimable]
        );
      expect(await community(restored)).toEqual(await community(frozen));
      expect(await community(restored)).toEqual([
        {
          slug: `deprovisioned-${claimable}`,
          is_active: false,
          deprovisioned_at: BigInt(atMs),
        },
      ]);
      // Every copied audit entry keeps its instant exactly.
      const instants = (client: postgres.Sql) =>
        client.unsafe<{ id: number; created_at: string }[]>(
          "SELECT id, to_char(created_at, 'YYYY-MM-DD HH24:MI:SS.MS') AS created_at FROM audit_entries WHERE id > $1 ORDER BY id",
          [marker]
        );
      const copied = await instants(restored);
      expect(copied.map((row) => row.id)).toEqual([claimAudit]);
      const frozenInstants = new Map(
        (await instants(frozen)).map((row) => [row.id, row.created_at])
      );
      for (const row of copied)
        expect(row.created_at).toBe(frozenInstants.get(row.id));
      expect(copied[0]!.created_at).toBe(utcText(atMs + 1000));
    }, 120_000);

    it('rolls back every change when the replay fails after it has started', async () => {
      const { frozen, restored } = await restorePair('rollback', {
        purge: true,
      });
      // After the backup the viewer is disabled and the doomed account deleted.
      await frozen.unsafe('UPDATE users SET is_active = false WHERE id = $1', [
        ids.viewerAlpha,
      ]);
      await frozen.unsafe('DELETE FROM users WHERE id = $1', [doomed]);
      // A stored identifier, the same in both databases (so its holder is not
      // replayed), that equals the temporary the viewer would be staged on.
      for (const client of [frozen, restored])
        await client.unsafe(
          'UPDATE users SET username = $1, username_normalized = $1 WHERE id = $2',
          [`replay tmp FORCED ${ids.viewerAlpha}`, ids.adminBeta]
        );
      const before = await snapshot(restored);
      const sequencesBefore = await sequences(restored);
      const message = await refusalOf(() =>
        replayAccountChangesPostgres(frozen, restored, marker, {
          tempSource: () => 'FORCED',
        })
      );
      expect(message).toContain('no collision-free temporary found');
      // The tombstone of the deleted account was written before the failure.
      expect(await snapshot(restored)).toEqual(before);
      expect(await sequences(restored)).toEqual(sequencesBefore);
    }, 120_000);

    it('refuses a claim token whose restored id is another token, after the account and authority changes have been made', async () => {
      const { frozen, restored } = await restorePair('token_guard', {
        purge: true,
      });
      // Changes the replay makes before it reaches the claim tokens.
      await frozen.unsafe('UPDATE users SET is_active = false WHERE id = $1', [
        ids.viewerAlpha,
      ]);
      await frozen.unsafe(
        'DELETE FROM community_stewards WHERE community_id = $1',
        [ids.alpha]
      );
      // Not something the application writes: the backup's token id is
      // another token in the frozen database, as after an earlier restore
      // rolled the sequence back.
      await frozen.unsafe(
        'UPDATE claim_tokens SET community_id = $1, token_hash = $2, consumed_at = $3 WHERE id = $4',
        [ids.beta, 'drill-another-token-hash', Date.now(), seededToken]
      );
      const before = await snapshot(restored);
      const sequencesBefore = await sequences(restored);
      const message = await refusalOf(() =>
        replayAccountChangesPostgres(frozen, restored, marker)
      );
      expect(message).toMatch(
        new RegExp(
          `claim token ${seededToken} of the restored database is not the frozen claim token ${seededToken}`
        )
      );
      expect(message).toContain('no account rows were changed');
      expect(message).not.toContain('drill-another-token-hash');
      expect(await snapshot(restored)).toEqual(before);
      expect(await sequences(restored)).toEqual(sequencesBefore);
    }, 120_000);

    it('refuses a frozen claim entry whose restored id is another entry, changing nothing', async () => {
      const { frozen, restored } = await restorePair('audit_id_taken', {
        purge: true,
      });
      // After the backup the community is claimed; its entry is the next id.
      const now = Date.now();
      await frozen.unsafe(
        'UPDATE claim_tokens SET consumed_at = $1, consumed_by = $2 WHERE id = $3',
        [now, ids.adminAlpha, seededToken]
      );
      const claim = await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [seededToken, ids.adminAlpha],
      });
      // Not something a replay writes: the restored database holds another
      // entry on that id already, as after an earlier restore rolled the
      // sequence back and something wrote there. Only the override replays
      // past the lineage check that entry fails.
      await restored.unsafe(
        "INSERT INTO audit_entries (id, community_id, action, resource_type, resource_ids, outcome) VALUES ($1, $2, 'user.update', 'user', '[]', 'failure')",
        [claim, ids.alpha]
      );
      const before = await snapshot(restored);
      const sequencesBefore = await sequences(restored);
      const message = await refusalOf(() =>
        replayAccountChangesPostgres(frozen, restored, marker, {
          allowUnrelatedLineage: true,
        })
      );
      expect(message).toBe(
        `post-restore: audit entry ${claim} of the restored database is another entry, not the frozen claim entry with that id; no account rows were changed.`
      );
      expect(await snapshot(restored)).toEqual(before);
      expect(await sequences(restored)).toEqual(sequencesBefore);
    }, 120_000);

    it('refuses, naming a replaced table the restored database lacks, before it locks anything', async () => {
      const { frozen, restored } = await restorePair('missing_table', {
        purge: true,
      });
      await restored.unsafe('DROP TABLE auth_throttle');
      const others = REPLAY_TABLES.filter(
        ([table]) => table !== 'auth_throttle'
      );
      const snapshotOthers = async (): Promise<Record<string, string[]>> => {
        const out: Record<string, string[]> = {};
        for (const [table, order] of others)
          out[table] = await rowsAsText(restored, table, order);
        return out;
      };
      const before = await snapshotOthers();
      const sequencesBefore = await sequences(restored);
      const message = await refusalOf(() =>
        replayAccountChangesPostgres(frozen, restored, marker)
      );
      expect(message).toContain(
        'table auth_throttle is missing from the restored database'
      );
      expect(await snapshotOthers()).toEqual(before);
      expect(await sequences(restored)).toEqual(sequencesBefore);
    }, 120_000);

    it('rolls both sequences back with the rows when the sequence step fails after the first one', async () => {
      const { frozen, restored } = await restorePair('seq_fail', {
        purge: true,
      });
      // After the backup: the viewer is disabled, the seeded token is
      // consumed, a claim entry is written past the marker and, after two
      // plain unconsumed tokens, a consumed token is issued. So the
      // audit_entries step really restarts, and the claim_tokens step has a
      // copied id above the sequence.
      await frozen.unsafe('UPDATE users SET is_active = false WHERE id = $1', [
        ids.viewerAlpha,
      ]);
      const now = Date.now();
      await frozen.unsafe(
        'UPDATE claim_tokens SET consumed_at = $1, consumed_by = $2 WHERE id = $3',
        [now, ids.adminAlpha, seededToken]
      );
      await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [seededToken, ids.adminAlpha],
      });
      // Two plain, unconsumed tokens take the next ids (2 and 3): never
      // consumed, the replay does not copy them, and the consumed token
      // below takes id 4, so the replay must restart claim_tokens at 5.
      await frozen.unsafe(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at) VALUES ($1, 'drill-plain-claim-hash-1', $2, $3, $4)",
        [ids.alpha, ids.adminAlpha, now - 1000, now + 3_600_000]
      );
      await frozen.unsafe(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at) VALUES ($1, 'drill-plain-claim-hash-2', $2, $3, $4)",
        [ids.alpha, ids.adminAlpha, now - 1000, now + 3_600_000]
      );
      const issued = await frozen.unsafe<{ id: number }[]>(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at, consumed_at, consumed_by) VALUES ($1, 'drill-second-claim-hash', $2, $3, $4, $5, $6) RETURNING id",
        [
          ids.beta,
          ids.adminBeta,
          now - 1000,
          now + 3_600_000,
          now,
          ids.adminBeta,
        ]
      );
      const secondToken = issued[0]!.id;
      expect(await sequences(restored)).toEqual({
        audit_entries: {
          name: expect.any(String),
          lastValue: BigInt(marker),
          isCalled: true,
        },
        claim_tokens: {
          name: expect.any(String),
          lastValue: BigInt(seededToken),
          isCalled: true,
        },
      });
      // One plain token on the restored copy takes id 2, so its sequence
      // stands on 2; MAXVALUE 2 is allowed (equal to the current value),
      // and the restart at 5 the copied id 4 needs is above it (22023).
      await restored.unsafe(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at) VALUES ($1, 'drill-restored-plain-claim-hash', $2, $3, $4)",
        [ids.alpha, ids.adminAlpha, now - 1000, now + 3_600_000]
      );
      const { name } = await sequenceState(restored, 'claim_tokens');
      await restored.unsafe(`ALTER SEQUENCE ${name} MAXVALUE 2`);
      const before = await snapshot(restored);
      const sequencesBefore = await sequences(restored);
      const message = await refusalOf(
        () => replayAccountChangesPostgres(frozen, restored, marker),
        printable
      );
      // The audit_entries sequence was restarted before the failure; its
      // restart went with the rows.
      expect(message).toBe('post-restore: a database error occurred (22023).');
      expect(await snapshot(restored)).toEqual(before);
      expect(await sequences(restored)).toEqual(sequencesBefore);
    }, 120_000);

    it('leaves the sequences and the rows as they were when the commit itself fails', async () => {
      const { frozen, restored } = await restorePair('seq_commit', {
        purge: true,
      });
      await frozen.unsafe('UPDATE users SET is_active = false WHERE id = $1', [
        ids.viewerAlpha,
      ]);
      const now = Date.now();
      await frozen.unsafe(
        'UPDATE claim_tokens SET consumed_at = $1, consumed_by = $2 WHERE id = $3',
        [now, ids.adminAlpha, seededToken]
      );
      await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [seededToken, ids.adminAlpha],
      });
      // A deferred constraint trigger on the restored database: the copied
      // claim entry is accepted, and the COMMIT that would keep it raises.
      await restored.unsafe(
        "CREATE FUNCTION drill_refuse_commit() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''drill: the commit is refused''; END'"
      );
      await restored.unsafe(
        'CREATE CONSTRAINT TRIGGER drill_commit_refused AFTER INSERT ON audit_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION drill_refuse_commit()'
      );
      try {
        const before = await snapshot(restored);
        const sequencesBefore = await sequences(restored);
        const message = await refusalOf(
          () => replayAccountChangesPostgres(frozen, restored, marker),
          printable
        );
        expect(message).toBe(
          'post-restore: a database error occurred (P0001).'
        );
        expect(await snapshot(restored)).toEqual(before);
        expect(await sequences(restored)).toEqual(sequencesBefore);
      } finally {
        await restored.unsafe(
          'DROP TRIGGER IF EXISTS drill_commit_refused ON audit_entries'
        );
        await restored.unsafe('DROP FUNCTION IF EXISTS drill_refuse_commit()');
      }
    }, 120_000);

    it('copies a claim made after the backup by an account created after the backup without its actor, and puts the actor back on a rerun', async () => {
      const { frozen, restored } = await restorePair('late_claim', {
        purge: true,
      });
      // After the backup, in the frozen database: an account is created, and
      // it claims the community the backup holds unclaimed.
      const late = await addUser(frozen, {
        email: 'late-claimant@claimme.drill.test',
        communityId: claimable,
        role: 'admin',
      });
      await addAudit(frozen, {
        communityId: claimable,
        actorId: late,
        action: 'user.create',
        resourceType: 'user',
        resourceIds: [late],
      });
      const now = Date.now();
      const issued = await frozen.unsafe<{ id: number }[]>(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at, consumed_at, consumed_by) VALUES ($1, 'drill-late-claim-hash', $2, $3, $4, $5, $6) RETURNING id",
        [claimable, ids.adminAlpha, now - 1000, now + 3_600_000, now, late]
      );
      const token = issued[0]!.id;
      const claim = await addAudit(frozen, {
        communityId: claimable,
        actorId: late,
        action: 'claim_token.consume',
        resourceType: 'claim_token',
        resourceIds: [token, late],
      });

      // The evidence is copied, without the reference to the missing account.
      const result = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(result.lineage).toBe('verified');
      expect(result.missing).toEqual([late]);
      expect(result.reconciled.claim_tokens).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 1,
      });
      expect(result.reconciled.claim_audit).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 1,
      });
      const tokenRow = (client: postgres.Sql) =>
        client.unsafe(
          'SELECT consumed_at, consumed_by FROM claim_tokens WHERE id = $1',
          [token]
        );
      const actorOf = (client: postgres.Sql) =>
        client.unsafe('SELECT actor_id FROM audit_entries WHERE id = $1', [
          claim,
        ]);
      expect(await tokenRow(restored)).toEqual([
        { consumed_at: BigInt(now), consumed_by: null },
      ]);
      expect(await actorOf(restored)).toEqual([{ actor_id: null }]);

      // The operator re-creates the account from the frozen database with its
      // id, and reruns: the references are put back.
      await copyUser(frozen, restored, late);
      const again = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(again.lineage).toBe('verified');
      expect(again.missing).toEqual([]);
      expect(again.reconciled.claim_audit).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(await actorOf(restored)).toEqual([{ actor_id: late }]);
      expect(await tokenRow(restored)).toEqual([
        { consumed_at: BigInt(now), consumed_by: late },
      ]);
    }, 120_000);

    it('stages a tombstone slug in two passes when a restored community still holds it', async () => {
      const { frozen, restored } = await restorePair('slug_chain', {
        purge: true,
      });
      // After the backup FIRST is deprovisioned, then SECOND: the writer
      // takes the first free tombstone slug, the one FIRST held until then.
      await deprovisionInFrozen(frozen, first);
      await deprovisionInFrozen(frozen, second);
      expect(await slugsOf(frozen, second, first)).toEqual([
        { id: second, slug: `deprovisioned-${second}` },
        { id: first, slug: `deprovisioned-${first}` },
      ]);
      // Hazard: the restored copy still holds SECOND's tombstone slug, on
      // FIRST.
      expect(await slugsOf(restored, second, first)).toEqual([
        { id: second, slug: 'drill-second' },
        { id: first, slug: `deprovisioned-${second}` },
      ]);

      const result = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(result.lineage).toBe('verified');
      expect(
        [...result.communitiesUpdated].sort((a, b) => Number(a) - Number(b))
      ).toEqual([second, first]);
      expect(await slugsOf(restored, second, first)).toEqual(
        await slugsOf(frozen, second, first)
      );
      // No temporary slug is left behind, and a rerun changes nothing.
      expect(
        await restored.unsafe(
          "SELECT count(*)::int AS n FROM communities WHERE slug LIKE 'restore-slug %'"
        )
      ).toEqual([{ n: 0 }]);
      const before = await snapshot(restored);
      const rerun = await replayAccountChangesPostgres(
        frozen,
        restored,
        marker
      );
      expect(rerun.lineage).toBe('verified');
      expect(rerun.communitiesUpdated).toEqual([]);
      expect(await snapshot(restored)).toEqual(before);
    }, 120_000);

    it('refuses a tombstone slug that a restored community keeps, changing nothing', async () => {
      const { frozen, restored } = await restorePair('slug_held', {
        purge: true,
      });
      // Nothing the application writes: the frozen database moved the holder
      // to another slug, so only the override replays past the lineage check.
      await frozen.unsafe('UPDATE communities SET slug = $1 WHERE id = $2', [
        'moved',
        keeper,
      ]);
      await deprovisionInFrozen(frozen, tombstoned);
      const before = await snapshot(restored);
      const sequencesBefore = await sequences(restored);
      const message = await refusalOf(() =>
        replayAccountChangesPostgres(frozen, restored, marker, {
          allowUnrelatedLineage: true,
        })
      );
      // The refusal names the tombstone slug it verified, and nothing else
      // of what the databases hold.
      expect(message).toMatch(
        /tombstone slug deprovisioned-[0-9]+ of community [0-9]+ is held by community [0-9]+ in the restored database; no rows were changed/
      );
      expect(message).not.toContain('moved');
      expect(message).not.toContain('drill-');
      expect(await snapshot(restored)).toEqual(before);
      expect(await sequences(restored)).toEqual(sequencesBefore);
    }, 120_000);

    it('reads the frozen database in one REPEATABLE READ READ ONLY transaction and locks the restored tables first', async () => {
      const { frozen, restored, frozenDb } = await restorePair('tx_scope', {
        purge: true,
      });
      // A replay that changes accounts.
      await afterTheBackup({ frozen, frozenDb });
      /** postgres.js's transaction, and its `begin`, as this case wraps them. */
      type Tx = postgres.TransactionSql<{ bigint: bigint }>;
      type Callback = (tx: Tx) => Promise<unknown>;
      type Begin = {
        (cb: Callback): Promise<unknown>;
        (options: string, cb: Callback): Promise<unknown>;
      };
      type Unsafe = (
        ...args: Parameters<Tx['unsafe']>
      ) => ReturnType<Tx['unsafe']>;
      /** What one client was asked to begin, and what its transaction sent. */
      interface Begun {
        times: number;
        options: string[];
        statements: string[];
      }
      const begun: Record<'frozen' | 'restored', Begun> = {
        frozen: { times: 0, options: [], statements: [] },
        restored: { times: 0, options: [], statements: [] },
      };
      // `begin` is an own property of a client, and `unsafe` of the
      // transaction object it hands its callback: both are replaced for the
      // duration of the replay, and put back afterwards.
      const originals = [
        Object.assign({}, { begin: frozen.begin }),
        Object.assign({}, { begin: restored.begin }),
      ];
      const record = (client: ExactClient, side: 'frozen' | 'restored') => {
        const seen = begun[side];
        const saved: Begin = client.begin;
        const wrapped: Begin = (...args: [Callback] | [string, Callback]) => {
          const [options, second] = args;
          const callback = typeof options === 'string' ? second : options;
          if (!callback)
            throw new Error('postgres.js began without a callback');
          seen.times += 1;
          if (typeof options === 'string') seen.options.push(options);
          const run = async (tx: Tx) => {
            const send: Unsafe = tx.unsafe;
            const recording: Unsafe = (...sent) => {
              seen.statements.push(sent[0]);
              return send(...sent);
            };
            Object.assign(tx, { unsafe: recording });
            return callback(tx);
          };
          return typeof options === 'string' ? saved(options, run) : saved(run);
        };
        Object.assign(client, { begin: wrapped });
      };
      record(frozen, 'frozen');
      record(restored, 'restored');
      try {
        const result = await replayAccountChangesPostgres(
          frozen,
          restored,
          marker
        );
        expect(result.lineage).toBe('verified');
        expect(result.replayed.length).toBeGreaterThan(0);
      } finally {
        Object.assign(frozen, originals[0]);
        Object.assign(restored, originals[1]);
      }
      // The frozen database is read in one transaction, at that isolation,
      // and with nothing but reads.
      expect(begun.frozen.times).toBe(1);
      expect(begun.frozen.options).toEqual([
        'ISOLATION LEVEL REPEATABLE READ READ ONLY',
      ]);
      expect(begun.frozen.statements.length).toBeGreaterThan(0);
      for (const statement of begun.frozen.statements)
        expect(statement.startsWith('SELECT')).toBe(true);
      // The restored transaction names every table it will lock first, then
      // locks them: every table the replay reads a decision from or writes,
      // before the first of those reads.
      expect(begun.restored.times).toBe(1);
      expect(begun.restored.options).toEqual([]);
      const lockedTables = [
        'users',
        'communities',
        'audit_entries',
        'claim_tokens',
        'sessions',
        'login_codes',
        'export_tokens',
        ...RECONCILED_TABLES.map((spec) => spec.name),
      ];
      expect(begun.restored.statements.slice(0, lockedTables.length)).toEqual(
        lockedTables.map(() => 'SELECT to_regclass($1) AS relation')
      );
      const [lockTimeout, lockTables] = begun.restored.statements.slice(
        lockedTables.length
      );
      expect(lockTimeout).toBe("SET LOCAL lock_timeout = '10s'");
      expect(lockTables).toBe(
        `LOCK TABLE ${lockedTables.map((table) => `"${table}"`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`
      );
      const firstSelect = begun.restored.statements.findIndex(
        (statement, index) =>
          index > lockedTables.length + 1 && statement.startsWith('SELECT')
      );
      expect(firstSelect).toBeGreaterThan(lockedTables.length + 1);
    }, 120_000);

    it('refuses the same database for frozen and restored, changing nothing', async () => {
      const { restored, restoredUrl } = await restorePair('same_database', {
        purge: true,
      });
      const before = await snapshot(restored);
      const sequencesBefore = await sequences(restored);
      // One client for both: one connection, so one database.
      const same = await refusalOf(() =>
        replayAccountChangesPostgres(restored, restored, marker)
      );
      expect(same).toContain(
        'the restored and the frozen database are one connection, so one database; nothing was changed.'
      );
      // Another connection to the restored database, as the frozen client: an
      // advisory lock the one holds, the other cannot take.
      const alias = exactClient(restoredUrl);
      open.push(alias);
      const other = await refusalOf(() =>
        replayAccountChangesPostgres(alias, restored, marker)
      );
      expect(other).toContain(
        'DATABASE_URL and POST_RESTORE_FROZEN_DATABASE_URL are the same database, so the purge would write to the frozen database; nothing was changed.'
      );
      expect(await snapshot(restored)).toEqual(before);
      expect(await sequences(restored)).toEqual(sequencesBefore);
    }, 120_000);

    it('prints neither an unsafe resource id nor a slug it did not verify', async () => {
      const { frozen, restored } = await restorePair('unsafe_resource_id', {
        purge: true,
      });
      // Not something the application can write: a resource id no double
      // holds exactly, so the account it names cannot be read exactly.
      const entry = await addAudit(frozen, {
        communityId: ids.alpha,
        actorId: ids.adminAlpha,
        action: 'user.update',
        resourceType: 'user',
        resourceIds: [2 ** 53],
      });
      const before = await snapshot(restored);
      const message = await refusalOf(() =>
        replayAccountChangesPostgres(frozen, restored, marker)
      );
      expect(message).toContain(`audit entry ${entry} (user.update)`);
      expect(message).toContain('not a safe integer');
      expect(message).not.toContain('9007199254740992');
      expect(await snapshot(restored)).toEqual(before);
    }, 120_000);

    it('opens the frozen database read only', async () => {
      const frozen = openFrozenClient(url!);
      try {
        const rows = await frozen.unsafe<
          {
            default_transaction_read_only: string;
          }[]
        >('SHOW default_transaction_read_only');
        expect(rows[0]!.default_transaction_read_only).toBe('on');
        await expect(
          frozen.unsafe('UPDATE communities SET beta = beta WHERE id = $1', [
            ids.alpha,
          ])
        ).rejects.toMatchObject({ code: '25006' });
      } finally {
        await frozen.end();
      }
    }, 120_000);

    it('the command line replays from the environment in a process that is not on UTC', async () => {
      // Not purged beforehand: the command purges first, then replays.
      const { frozen, restored, frozenUrl, restoredUrl, frozenDb } =
        await restorePair('cli');
      const late = await afterTheBackup({ frozen, frozenDb });
      const password = decodeURIComponent(new URL(restoredUrl).password);
      expect(password).not.toBe('');
      const r = spawnSync(
        'npx',
        [
          'tsx',
          CLI,
          'postgres',
          '--replay-from',
          '--after-audit-id',
          String(marker),
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            DATABASE_URL: restoredUrl,
            POST_RESTORE_FROZEN_DATABASE_URL: frozenUrl,
            TZ: 'America/Sao_Paulo',
          },
        }
      );
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain(password);
      expect(r.stderr).not.toContain(password);
      const report = JSON.parse(r.stdout.trim().split('\n').at(-1)!);
      expect(report.purge.sessionsDeleted).toBe(1); // the seeded session
      expect(report.replay.lineage).toBe('verified');
      expect(report.replay.replayed).toEqual(
        expect.arrayContaining([
          ids.viewerAlpha,
          ids.adminAlpha,
          ids.editorAlpha,
        ])
      );
      expect(report.replay.missing).toEqual([late]);
      expect(report.replay.removed).toEqual([doomed]);
      // ... and the restored copy holds what was replayed.
      expect(await userColumn(restored, 'is_active', ids.viewerAlpha)).toBe(
        false
      );
      expect(await userColumn(restored, 'password_hash', ids.adminAlpha)).toBe(
        'changed-after-the-backup'
      );
      expect(await userColumn(restored, 'email', ids.editorAlpha)).toBe(
        'viewer@alpha.drill.test'
      );
      expect(
        await restored.unsafe('SELECT count(*)::int AS n FROM sessions')
      ).toEqual([{ n: 0 }]);
    }, 120_000);

    /**
     * The command line as an operator runs it: the two URLs in the
     * environment, never in the arguments. By default it replays everything
     * past the backup's highest audit id.
     */
    const commandLine = (
      env: Record<string, string>,
      args: string[] = [
        'postgres',
        '--replay-from',
        '--after-audit-id',
        String(marker),
      ]
    ) =>
      spawnSync('npx', ['tsx', CLI, ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...env },
      });

    it('the command line refuses the same database for frozen and restored before it purges', async () => {
      // Not purged beforehand: nothing of this command may purge it.
      const { restored, restoredUrl } = await restorePair('cli_same');
      const password = decodeURIComponent(new URL(restoredUrl).password);
      expect(password).not.toBe('');
      const sessions = () =>
        restored.unsafe('SELECT count(*)::int AS n FROM sessions');
      const superseded = () =>
        restored.unsafe<{ id: number; superseded_at: bigint | null }[]>(
          'SELECT id, superseded_at FROM claim_tokens ORDER BY id'
        );
      const sessionsBefore = await sessions();
      const supersededBefore = await superseded();
      expect(sessionsBefore[0]!.n).toBeGreaterThan(0);
      expect(supersededBefore.length).toBeGreaterThan(0);
      // The frozen database is the restored one by another spelling of its
      // URL: postgres.js passes a URL parameter it does not know on to the
      // server, so this is another connection string for the same database.
      const r = commandLine({
        DATABASE_URL: restoredUrl,
        POST_RESTORE_FROZEN_DATABASE_URL: `${restoredUrl}?application_name=drill-frozen-alias`,
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('are the same database');
      expect(r.stderr).not.toContain(password);
      expect(r.stdout).not.toContain('"purge"'); // no report: nothing ran
      expect(await sessions()).toEqual(sessionsBefore);
      expect(await superseded()).toEqual(supersededBefore);
    }, 120_000);

    it('the command line purges, then refuses a replay after it has begun to write, and changes no account row', async () => {
      const { frozen, restored, frozenUrl, restoredUrl } =
        await restorePair('cli_refused');
      // The staging of the token guard case, in the frozen database: the
      // viewer is disabled, a steward is removed, and the backup's token id
      // is another token. The replay writes the first two, then refuses.
      await frozen.unsafe('UPDATE users SET is_active = false WHERE id = $1', [
        ids.viewerAlpha,
      ]);
      await frozen.unsafe(
        'DELETE FROM community_stewards WHERE community_id = $1',
        [ids.alpha]
      );
      await frozen.unsafe(
        'UPDATE claim_tokens SET community_id = $1, token_hash = $2, consumed_at = $3 WHERE id = $4',
        [ids.beta, 'drill-another-token-hash', Date.now(), seededToken]
      );
      const before = await snapshot(restored);
      const password = decodeURIComponent(new URL(restoredUrl).password);
      const r = commandLine({
        DATABASE_URL: restoredUrl,
        POST_RESTORE_FROZEN_DATABASE_URL: frozenUrl,
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('claim token');
      // The refusal says what did happen before it.
      const lastLine = r.stderr.trim().split('\n').at(-1)!;
      expect(
        lastLine.endsWith('Sessions, login codes and claim tokens were purged.')
      ).toBe(true);
      expect(r.stderr).not.toContain(password);
      expect(r.stderr).not.toContain('drill-another-token-hash');
      // The purge was committed before the replay...
      expect(
        await restored.unsafe('SELECT count(*)::int AS n FROM sessions')
      ).toEqual([{ n: 0 }]);
      // ... and no account row, steward row or community flag changed.
      expect(await snapshot(restored)).toEqual(before);
    }, 120_000);

    it('the command line prints one fixed sentence for an error it does not own', async () => {
      // No server is reached: postgres.js refuses this URL while the client
      // is constructed, and its own error quotes the value it refuses.
      const base = new URL(url!);
      const password = decodeURIComponent(base.password);
      const r = commandLine({
        DATABASE_URL: `${base.toString()}?target_session_attrs=drill-unsupported-value`,
        POST_RESTORE_FROZEN_DATABASE_URL: base.toString(),
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('unexpected error');
      // One line, the fixed sentence, and nothing of the error itself.
      expect(r.stderr.trim().split('\n').at(-1)).toBe(
        'post-restore: an unexpected error occurred; its text is not printed because it may quote a connection string or a row value.'
      );
      expect(r.stderr).not.toContain('drill-unsupported-value');
      expect(r.stderr).not.toContain(password);
    }, 120_000);
  }
);
