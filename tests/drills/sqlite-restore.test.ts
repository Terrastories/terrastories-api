/**
 * Restore drill, Node/SQLite field-kit profile (#136).
 *
 * Runs the real scripts/field-kit-backup.sh against a seeded database and
 * upload tree, restores the archive into a fresh database file, and checks
 * counts, per-table checksums, community ownership invariants, an app smoke on
 * the restored state and the session-revocation hazard (SPEC-V2 section 7
 * Backups, docs/OPERATIONS-GOVERNANCE.md section 6.5).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { sql } from 'drizzle-orm';
import { AdminRepository } from '../../src/repositories/admin.repository.js';
import { communityUnclaimedAndEmptySql } from '../../src/repositories/bootstrap.repository.js';
import { CommunitySovereigntyRepository } from '../../src/repositories/community-sovereignty.repository.js';
import { createHonoApp } from '../../src/hono-app.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS,
} from '../../src/shared/auth-policy.js';
import {
  makeDerivedKey,
  makeServerSecret,
  makeVerifierSalt,
} from '../hono/auth-test-utils.js';
import {
  applyPostRestoreSqlite,
  replayAccountChanges,
} from '../../scripts/ops/post-restore.js';
import { rawUploadRequest } from '../helpers/raw-upload.js';
import {
  DRILL_ACCOUNTS,
  DRILL_KEY,
  DRILL_VIEWER_CODE,
  OWNERSHIP_INVARIANTS,
  diffSnapshots,
  migrationVersion,
  seedDrillDataset,
  snapshotSqlite,
  writeDrillReport,
  type DrillIds,
  type Snapshot,
} from './drill-helpers.js';

const ORIGIN = 'https://drill.example.test';
const SCRIPT = path.join(process.cwd(), 'scripts/field-kit-backup.sh');
const HELPER = path.join(process.cwd(), 'scripts/ops/sqlite-backup.mjs');
const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const sha256 = (bytes: Uint8Array | Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

const root = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-sqlite-'));
const liveData = path.join(root, 'data');
const liveUploads = path.join(root, 'uploads');
const backups = path.join(root, 'backups');
const restoreRoot = path.join(root, 'restore');
const liveTiles = path.join(root, 'tiles');
const livePath = path.join(liveData, 'field-kit.db');
// Out-of-band erasure records: never mounted into the backup (SPEC-V2 section 7).
const erasureRecords = path.join(root, 'erasure-records');
for (const d of [liveData, liveUploads, backups, restoreRoot, erasureRecords])
  mkdirSync(d, { recursive: true });

let live: Sqlite.Database;
let ids: DrillIds;
let liveApp: ReturnType<typeof createHonoApp>;
let before: Snapshot;
const media: { recent?: string; aged?: string } = {};
const cookies: Record<string, string> = {};
let archiveName = '';
let auditMarker = 0;
const newAdminKey = makeDerivedKey();
let backupMs = 0;
let restoreMs = 0;
const openApps: Sqlite.Database[] = [];

async function buildApp(db: Sqlite.Database, uploadsRoot: string) {
  const orm = drizzle(db);
  const storage = await createLocalStorage(uploadsRoot);
  return createHonoApp({
    repository: new HonoFoundationRepository(orm),
    serverSecret: makeServerSecret(),
    secureCookies: false,
    publicOrigin: ORIGIN,
    corsOrigins: [],
    storage,
    mediaCleanup: new MediaCleanupCoordinator(orm, storage),
  });
}

async function login(
  app: ReturnType<typeof createHonoApp>,
  email: string,
  slug: string,
  key: string = DRILL_KEY
): Promise<string> {
  const res = await app.request(`${ORIGIN}/v2/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identifier: email,
      derivedKey: key,
      communitySlug: slug,
    }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function upload(
  app: ReturnType<typeof createHonoApp>,
  cookie: string,
  bytes: Uint8Array
): Promise<string> {
  const raw = rawUploadRequest({
    filename: 'photo.png',
    contentType: 'image/png',
    bytes,
  });
  const res = await app.request(`${ORIGIN}/v2/media${raw.search}`, {
    method: 'POST',
    headers: { ...raw.headers, cookie },
    body: raw.body,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { data: { id: string } }).data.id;
}

const get = (
  app: ReturnType<typeof createHonoApp>,
  url: string,
  cookie?: string
) => app.request(`${ORIGIN}${url}`, cookie ? { headers: { cookie } } : {});

beforeAll(async () => {
  live = new Sqlite(livePath);
  live.pragma('foreign_keys = ON');
  const orm = drizzle(live);
  migrate(orm, { migrationsFolder: 'src/db/migrations' });
  ids = await seedDrillDataset(orm);
  // Bytes for the seeded files rows (the backup verifies every referenced key).
  for (const communityId of [ids.alpha, ids.beta]) {
    mkdirSync(path.join(liveUploads, `communities/${communityId}`), {
      recursive: true,
    });
    writeFileSync(
      path.join(liveUploads, `communities/${communityId}/story.png`),
      PNG
    );
  }
  mkdirSync(path.join(liveTiles, 'z0'), { recursive: true });
  writeFileSync(path.join(liveTiles, 'z0/0.pbf'), 'tile-bytes');
  liveApp = await buildApp(live, liveUploads);

  cookies.editor = await login(
    liveApp,
    DRILL_ACCOUNTS.editorAlpha,
    'drill-alpha'
  );
  cookies.viewer = await login(
    liveApp,
    DRILL_ACCOUNTS.viewerAlpha,
    'drill-alpha'
  );
  media.recent = await upload(liveApp, cookies.editor, PNG);
  media.aged = await upload(
    liveApp,
    cookies.editor,
    Uint8Array.from([...PNG, 0])
  );
  // Age the file past 7 days: the backup must still contain it.
  const agedKey = path.join(
    liveUploads,
    `communities/${ids.alpha}/media/${media.aged}`
  );
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  utimesSync(agedKey, old, old);

  // Authority/credential fixtures present at backup time (#136, 6.5).
  const nowMs = Date.now();
  live
    .prepare(
      'INSERT INTO community_stewards (community_id, user_id, designated_by, designated_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(ids.alpha, ids.viewerAlpha, ids.adminAlpha, nowMs, nowMs);
  live
    .prepare(
      'UPDATE users SET reset_password_token = ?, reset_password_sent_at = ?, remember_created_at = ? WHERE id = ?'
    )
    .run('reset-token-sentinel', nowMs, nowMs, ids.viewerAlpha);
  live
    .prepare(
      "INSERT INTO export_jobs (id, community_id, requested_by, status, created_at, expires_at) VALUES ('job-1', ?, ?, 'ready', ?, ?)"
    )
    .run(ids.alpha, ids.adminAlpha, nowMs, nowMs + 3600_000);
  live
    .prepare(
      "INSERT INTO export_tokens (job_id, community_id, requested_by, artifact, token_hash, created_at, expires_at) VALUES ('job-1', ?, ?, 'manifest', 'export-token-hash', ?, ?)"
    )
    .run(ids.alpha, ids.adminAlpha, nowMs, nowMs + 3600_000);
  live
    .prepare(
      "INSERT INTO community_sovereignty_requests (id, community_id, kind, state, initiated_by, initiated_by_role, requested_at, notice_ends_at, updated_at) VALUES ('req-1', ?, 'withdrawal', 'notice', ?, 'admin', ?, ?, ?)"
    )
    .run(ids.alpha, ids.adminAlpha, nowMs, nowMs + 86_400_000, nowMs);
  live
    .prepare(
      "INSERT INTO community_archive_custody (community_id, custodian_type, custodian_user_id, status, retention_until, created_at, updated_at) VALUES (?, 'steward', ?, 'held', ?, ?, ?)"
    )
    .run(ids.alpha, ids.viewerAlpha, nowMs + 86_400_000, nowMs, nowMs);
  live
    .prepare(
      "INSERT INTO installation_bootstrap (id, setup_id, community_id, admin_user_id, completed_at) VALUES (1, 'setup-1', ?, ?, ?)"
    )
    .run(ids.alpha, ids.adminAlpha, nowMs);

  before = snapshotSqlite(live);

  // Real backup procedure (live, database open and idle).
  const started = Date.now();
  // Run under sh (dash here, BusyBox ash in the container), not bash.
  auditMarker = (
    live
      .prepare('SELECT coalesce(max(id), 0) AS m FROM audit_entries')
      .get() as {
      m: number;
    }
  ).m;
  execFileSync('sh', [SCRIPT], {
    env: {
      ...process.env,
      SQLITE_BACKUP_HELPER: HELPER,
      BACKUP_DIR: backups,
      DATA_DIR: liveData,
      UPLOADS_DIR: liveUploads,
      TILES_DIR: liveTiles,
      BACKUP_COMPRESSION: 'true',
    },
    stdio: 'pipe',
  });
  backupMs = Date.now() - started;
  archiveName = readdirSync(backups).find((f) => f.endsWith('.tar.gz')) ?? '';

  // Sessions revoked after the backup: the editor logs out, the viewer's
  // account is deactivated through the real trigger path (row deletion).
  const logout = await liveApp.request(`${ORIGIN}/v2/auth/logout`, {
    method: 'POST',
    headers: { cookie: cookies.editor!, origin: ORIGIN },
  });
  expect([200, 204]).toContain(logout.status);
  // Live revocation is real before any restore is judged.
  expect((await get(liveApp, '/v2/auth/me', cookies.editor)).status).toBe(401);

  // Credentials consumed or changed after the backup: the viewer redeems its
  // login code, a claim token is consumed, and an administrator disables the
  // viewer (audited as user.update).
  const redeem = await liveApp.request(`${ORIGIN}/v2/auth/recovery/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: DRILL_VIEWER_CODE,
      identifier: DRILL_ACCOUNTS.viewerAlpha,
      communitySlug: 'drill-alpha',
    }),
  });
  expect(redeem.status).toBe(200);
  live
    .prepare(
      'UPDATE claim_tokens SET consumed_at = ? WHERE consumed_at IS NULL'
    )
    .run(Date.now());
  const adminCookie = await login(
    liveApp,
    DRILL_ACCOUNTS.adminAlpha,
    'drill-alpha'
  );
  // The admin also changes their own password (auth.password.change).
  const passwordChange = await liveApp.request(`${ORIGIN}/v2/auth/password`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: adminCookie,
      origin: ORIGIN,
    },
    body: JSON.stringify({
      currentDerivedKey: DRILL_KEY,
      algorithm: ARGON2ID_ALGORITHM,
      salt: makeVerifierSalt(),
      params: { ...ARGON2ID_PARAMS },
      derivedKey: newAdminKey,
    }),
  });
  expect(passwordChange.status).toBe(200);
  // The change revokes the other sessions and issues a fresh one.
  const freshAdminCookie = (
    passwordChange.headers.get('set-cookie') ?? ''
  ).split(';')[0]!;
  const disable = await liveApp.request(
    `${ORIGIN}/v2/users/${ids.viewerAlpha}`,
    {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: freshAdminCookie,
        origin: ORIGIN,
      },
      body: JSON.stringify({ status: 'disabled' }),
    }
  );
  expect(disable.status).toBe(200);
  expect(
    (
      await liveApp.request(`${ORIGIN}/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: DRILL_ACCOUNTS.viewerAlpha,
          derivedKey: DRILL_KEY,
          communitySlug: 'drill-alpha',
        }),
      })
    ).status
  ).toBe(401);
  // Authority changes after the backup (not audited here on purpose).
  const later = Date.now();
  live.prepare('DELETE FROM community_stewards').run(); // steward removed
  live
    .prepare(
      "UPDATE community_sovereignty_requests SET state = 'cancelled', cancelled_at = ?, cancelled_by = ?, updated_at = ?"
    )
    .run(later, ids.adminAlpha, later);
  live
    .prepare(
      "UPDATE community_archive_custody SET status = 'destroyed', destroyed_at = ?, updated_at = ?"
    )
    .run(later, later);
  live.prepare('UPDATE installation_bootstrap SET admin_user_id = NULL').run();
  live
    .prepare(
      "INSERT INTO auth_throttle (key, kind, community_id, failures, window_started_at, blocked_until) VALUES ('drill-throttle', 'ip', NULL, 9, ?, ?)"
    )
    .run(later, later + 3600_000);
}, 120_000);

afterAll(() => {
  live?.close();
  while (openApps.length > 0) openApps.pop()?.close();
});

/** Restore: extract the archive and copy the database into a fresh file. */
function restore(label: string, postRestore: boolean) {
  const started = Date.now();
  const dir = path.join(restoreRoot, label);
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', path.join(backups, archiveName), '-C', dir]);
  const base = path.join(dir, archiveName.replace(/\.tar\.gz$/, ''));
  const dbFile = path.join(dir, 'restored.db');
  copyFileSync(path.join(base, 'data/field-kit.db'), dbFile);
  const db = new Sqlite(dbFile);
  openApps.push(db);
  db.pragma('foreign_keys = ON');
  // Operator step (governance 6.5): a restore never revives revoked credentials.
  if (postRestore) applyPostRestoreSqlite(db);
  restoreMs = Date.now() - started;
  // cp --parents keeps the absolute source path under the archive root.
  return { db, uploads: path.join(base, liveUploads), base };
}

describe('SQLite field-kit restore drill (#136)', () => {
  it('produces a compressed archive with data, uploads and a manifest, without erasure records', () => {
    expect(archiveName).toMatch(/^fieldkit_backup_\d{8}_\d{6}\.tar\.gz$/);
    const listing = execFileSync('tar', [
      '-tzf',
      path.join(backups, archiveName),
    ])
      .toString()
      .split('\n');
    expect(listing.some((l) => l.endsWith('/data/field-kit.db'))).toBe(true);
    expect(listing.some((l) => l.endsWith('/uploads_manifest.txt'))).toBe(true);
    expect(listing.some((l) => l.endsWith('/backup_info.json'))).toBe(true);
    expect(listing.some((l) => l.includes('erasure-records'))).toBe(false);
  });

  it('restores identical row counts and per-table checksums, and keeps ownership invariants', () => {
    const { db } = restore('verify', false);
    const after = snapshotSqlite(db);
    expect(diffSnapshots(before, after)).toEqual([]);
    expect(Object.keys(after)).toContain('__drizzle_migrations');
    expect(after.stories!.count).toBe(3);
    expect(after.communities!.count).toBe(2);

    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.pragma('foreign_key_check')).toEqual([]);
    for (const [name, query] of Object.entries(OWNERSHIP_INVARIANTS)) {
      expect({ name, violations: db.prepare(query).all() }).toEqual({
        name,
        violations: [],
      });
    }
    // Per-community counts: nothing moved between communities.
    const perCommunity = db
      .prepare(
        'SELECT community_id AS c, count(*) AS n FROM stories GROUP BY community_id ORDER BY community_id'
      )
      .all();
    expect(perCommunity).toEqual([
      { c: ids.alpha, n: 2 },
      { c: ids.beta, n: 1 },
    ]);

    writeDrillReport('sqlite', {
      backup: 'scripts/field-kit-backup.sh',
      schema: migrationVersion('sqlite'),
      appliedMigrations: (
        db.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as {
          n: number;
        }
      ).n,
      tables: after,
      timingsMs: { backup: backupMs, restore: restoreMs },
    });
  });

  it('serves the restored database: login, story read, media metadata and bytes, public audience', async () => {
    const { db, uploads } = restore('smoke', true);
    const app = await buildApp(db, uploads);

    const editor = await login(app, DRILL_ACCOUNTS.editorAlpha, 'drill-alpha');
    const story = await get(app, `/v2/stories/${ids.storyAlphaPublic}`, editor);
    expect(story.status).toBe(200);
    expect(JSON.stringify(await story.json())).toContain('Alpha Public Story');

    const meta = await get(app, `/v2/media/${media.recent}/metadata`, editor);
    expect(meta.status).toBe(200);
    const checksum = ((await meta.json()) as { data: { checksum: string } })
      .data.checksum;
    expect(checksum).toBe(sha256(PNG));
    const bytes = await get(app, `/v2/media/${media.recent}`, editor);
    expect(bytes.status).toBe(200);
    expect(sha256(Buffer.from(await bytes.arrayBuffer()))).toBe(checksum);

    // Sovereignty: foreign community content stays invisible, restricted stays hidden.
    const foreign = await get(
      app,
      `/v2/stories/${ids.storyBetaPublic}`,
      editor
    );
    expect(foreign.status).toBe(404);
    const restricted = await get(
      app,
      `/v2/stories/${ids.storyAlphaRestricted}`,
      editor
    );
    expect(restricted.status).toBe(404);
    const publicList = await get(
      app,
      '/v2/public/communities/drill-alpha/stories'
    );
    expect(publicList.status).toBe(200);
    const publicText = JSON.stringify(await publicList.json());
    expect(publicText).toContain('Alpha Public Story');
    expect(publicText).not.toContain('Alpha Restricted Story');
    expect(publicText).not.toContain('Beta Public Story');
  });

  it('does not revive sessions, consumed login codes or claim tokens revoked after the backup once post-restore runs', async () => {
    // The backup holds the editor session, an unconsumed viewer login code and
    // an unconsumed claim token; the live system then revoked/consumed them.
    const hazard = restore('hazard', false);
    const hazardApp = await buildApp(hazard.db, hazard.uploads);
    const revived = await get(hazardApp, '/v2/auth/me', cookies.editor);
    // Documents why the post-restore step is mandatory: without it the restored
    // file authenticates a token the community already revoked.
    expect(revived.status).toBe(200);
    const redeemBody = JSON.stringify({
      code: DRILL_VIEWER_CODE,
      identifier: DRILL_ACCOUNTS.viewerAlpha,
      communitySlug: 'drill-alpha',
    });
    const redeemRequest = (app: ReturnType<typeof createHonoApp>) =>
      app.request(`${ORIGIN}/v2/auth/recovery/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: redeemBody,
      });
    expect((await redeemRequest(hazardApp)).status).toBe(200);

    const purged = restore('purged', true);
    const purgedApp = await buildApp(purged.db, purged.uploads);
    expect((await get(purgedApp, '/v2/auth/me', cookies.editor)).status).toBe(
      401
    );
    expect((await get(purgedApp, '/v2/auth/me', cookies.viewer)).status).toBe(
      401
    );
    expect(
      (
        purged.db.prepare('SELECT count(*) AS n FROM sessions').get() as {
          n: number;
        }
      ).n
    ).toBe(0);
    expect((await redeemRequest(purgedApp)).status).toBe(401);
    const claim = purged.db
      .prepare('SELECT consumed_at, superseded_at FROM claim_tokens')
      .get() as { consumed_at: number | null; superseded_at: number | null };
    expect(claim.superseded_at).not.toBeNull();
  });

  it('reverts account changes to backup time and replays them from the frozen database audit log', async () => {
    // Serving a restored copy writes audit rows, so the "reverted" state is shown
    // on a separate copy; the copy that is replayed has served no traffic.
    const demo = restore('replay-demo', true);
    const demoApp = await buildApp(demo.db, demo.uploads);
    const { db, uploads } = restore('replay', true);
    const app = await buildApp(db, uploads);
    const loginOn = (
      target: ReturnType<typeof createHonoApp>,
      email: string,
      key: string
    ) =>
      target.request(`${ORIGIN}/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: email,
          derivedKey: key,
          communitySlug: 'drill-alpha',
        }),
      });
    const loginAs = (email: string, key: string) => loginOn(app, email, key);
    // Reverted: the viewer was disabled and the admin changed their own
    // password after the backup, but the restored rows predate both.
    expect(
      (await loginOn(demoApp, DRILL_ACCOUNTS.viewerAlpha, DRILL_KEY)).status
    ).toBe(200);
    expect(
      (await loginOn(demoApp, DRILL_ACCOUNTS.adminAlpha, DRILL_KEY)).status
    ).toBe(200);
    expect(
      (await loginOn(demoApp, DRILL_ACCOUNTS.adminAlpha, newAdminKey)).status
    ).toBe(401);

    // Runbook step: replay account changes from the frozen pre-restore database.
    const { replayed, missing } = replayAccountChanges(live, db, auditMarker);
    expect(replayed).toEqual(
      expect.arrayContaining([ids.viewerAlpha, ids.adminAlpha])
    );
    expect(missing).toEqual([]);
    expect((await loginAs(DRILL_ACCOUNTS.viewerAlpha, DRILL_KEY)).status).toBe(
      401
    );
    // The self password change (audited under resource_type 'auth') is replayed.
    expect((await loginAs(DRILL_ACCOUNTS.adminAlpha, DRILL_KEY)).status).toBe(
      401
    );
    expect((await loginAs(DRILL_ACCOUNTS.adminAlpha, newAdminKey)).status).toBe(
      200
    );
  });

  it('replays a username/email swap between two users without a unique conflict', () => {
    const { db } = restore('swap', true);
    const cols = 'username, username_normalized, email, email_normalized';
    const row = (id: number) =>
      live.prepare(`SELECT ${cols} FROM users WHERE id = ?`).get(id) as Record<
        string,
        string
      >;
    const a = row(ids.editorAlpha);
    const b = row(ids.viewerAlpha);
    // Live: the two users exchange identifiers after the backup (via a temp value).
    const set = live.prepare(
      `UPDATE users SET username = @username, username_normalized = @username_normalized, email = @email, email_normalized = @email_normalized WHERE id = @id`
    );
    live.transaction(() => {
      set.run({
        id: ids.editorAlpha,
        username: 'tmp-x',
        username_normalized: 'tmp-x',
        email: 'tmp-x@t.test',
        email_normalized: 'tmp-x@t.test',
      });
      set.run({ id: ids.viewerAlpha, ...a });
      set.run({ id: ids.editorAlpha, ...b });
    })();
    live
      .prepare(
        "INSERT INTO audit_entries (actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, 'user.update', 'user', ?, 'success', ?)"
      )
      .run(
        ids.adminAlpha,
        JSON.stringify([ids.editorAlpha, ids.viewerAlpha]),
        Date.now()
      );
    // An unrelated restored account holds the exact old temporary value of a
    // replayed user (the previous scheme used 'replay-tmp-<id>').
    db.prepare(
      'UPDATE users SET username = ?, username_normalized = ?, email_normalized = ? WHERE id = ?'
    ).run(
      `replay-tmp-${ids.editorAlpha}`,
      `replay-tmp-${ids.editorAlpha}`,
      `replay-tmp-${ids.editorAlpha}@replay.invalid`,
      ids.adminBeta
    );
    // Mirror it in the frozen DB: the account is unchanged between the two, so
    // the row comparison leaves it alone.
    const origBeta = live
      .prepare(
        'SELECT username, username_normalized, email_normalized FROM users WHERE id = ?'
      )
      .get(ids.adminBeta) as Record<string, string>;
    live
      .prepare(
        'UPDATE users SET username = ?, username_normalized = ?, email_normalized = ? WHERE id = ?'
      )
      .run(
        `replay-tmp-${ids.editorAlpha}`,
        `replay-tmp-${ids.editorAlpha}`,
        `replay-tmp-${ids.editorAlpha}@replay.invalid`,
        ids.adminBeta
      );
    const adminBetaBefore = db
      .prepare('SELECT username FROM users WHERE id = ?')
      .get(ids.adminBeta);
    const { replayed } = replayAccountChanges(live, db, auditMarker);
    expect(replayed).toEqual(
      expect.arrayContaining([ids.editorAlpha, ids.viewerAlpha])
    );
    const restoredEditor = db
      .prepare(`SELECT ${cols} FROM users WHERE id = ?`)
      .get(ids.editorAlpha);
    expect(restoredEditor).toEqual(b);
    expect(
      db.prepare('SELECT username FROM users WHERE id = ?').get(ids.adminBeta)
    ).toEqual(adminBetaBefore);
    live
      .prepare(
        'UPDATE users SET username = ?, username_normalized = ?, email_normalized = ? WHERE id = ?'
      )
      .run(
        origBeta.username,
        origBeta.username_normalized,
        origBeta.email_normalized,
        ids.adminBeta
      );
  });

  it('regenerates a temporary identifier that collides with a stored row', () => {
    const { db } = restore('collide', true);
    const cols = 'username, username_normalized, email, email_normalized';
    const frozenViewer = live
      .prepare(`SELECT ${cols} FROM users WHERE id = ?`)
      .get(ids.viewerAlpha);
    live
      .prepare(
        "INSERT INTO audit_entries (actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, 'user.update', 'user', ?, 'success', ?)"
      )
      .run(ids.adminAlpha, JSON.stringify([ids.viewerAlpha]), Date.now());
    // A stored row (same in the frozen DB, so it is not replayed) already
    // equals the first candidate the generator yields.
    const origName = (
      live
        .prepare('SELECT username FROM users WHERE id = ?')
        .get(ids.adminBeta) as { username: string }
    ).username;
    for (const target of [db, live])
      target
        .prepare('UPDATE users SET username = ? WHERE id = ?')
        .run(`replay tmp FORCED ${ids.viewerAlpha}`, ids.adminBeta);
    const tokens = ['FORCED', 'SECOND'];
    const { replayed } = replayAccountChanges(live, db, auditMarker, {
      tempSource: () => tokens.shift() ?? 'EXHAUSTED',
    });
    expect(replayed).toContain(ids.viewerAlpha);
    expect(tokens).toEqual([]); // the first candidate was rejected, the second used
    expect(
      db.prepare(`SELECT ${cols} FROM users WHERE id = ?`).get(ids.viewerAlpha)
    ).toEqual(frozenViewer);
    expect(
      (
        db
          .prepare('SELECT username FROM users WHERE id = ?')
          .get(ids.adminBeta) as {
          username: string;
        }
      ).username
    ).toBe(`replay tmp FORCED ${ids.viewerAlpha}`);
    live
      .prepare('UPDATE users SET username = ? WHERE id = ?')
      .run(origName, ids.adminBeta);
  });

  it('reports users created after the backup that have no restored row', () => {
    const { db } = restore('missing', true);
    live
      .prepare(
        "INSERT INTO audit_entries (actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, 'user.create', 'user', ?, 'success', ?)"
      )
      .run(ids.adminAlpha, JSON.stringify([999]), Date.now());
    live
      .prepare(
        "INSERT INTO users (id, email, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at) VALUES (999, 'late@alpha.drill.test', 'L', 'U', 'viewer', ?, 1, 'x', 1, 1)"
      )
      .run(ids.alpha);
    const { missing } = replayAccountChanges(live, db, auditMarker);
    expect(missing).toEqual([999]);
  });

  it('writes the archive owner-only and reports hold no secrets', () => {
    expect(statSync(path.join(backups, archiveName)).mode & 0o777).toBe(0o600);
    const report = writeDrillReport('sqlite-secret-check', {
      schema: migrationVersion('sqlite'),
    });
    const text = readFileSync(report, 'utf8');
    for (const secret of [DRILL_KEY, DRILL_VIEWER_CODE])
      expect(text).not.toContain(secret);
  });

  it('backs up the tiles directory', () => {
    const { base } = restore('tiles', true);
    expect(readFileSync(path.join(base, 'tiles/z0/0.pbf'), 'utf8')).toBe(
      'tile-bytes'
    );
  });

  it('restores media older than 7 days byte-identical and every manifest entry exists', () => {
    const { base, uploads } = restore('window', true);
    const manifest = readFileSync(
      path.join(base, 'uploads_manifest.txt'),
      'utf8'
    )
      .split('\n')
      .filter(Boolean);
    const recentKey = `${liveUploads}/communities/${ids.alpha}/media/${media.recent}`;
    const agedKey = `${liveUploads}/communities/${ids.alpha}/media/${media.aged}`;
    expect(manifest).toContain(recentKey);
    expect(manifest).toContain(agedKey);
    expect(
      existsSync(
        path.join(uploads, `communities/${ids.alpha}/media/${media.recent}`)
      )
    ).toBe(true);
    const agedRestored = path.join(
      uploads,
      `communities/${ids.alpha}/media/${media.aged}`
    );
    expect(existsSync(agedRestored)).toBe(true);
    expect(sha256(readFileSync(agedRestored))).toBe(
      sha256(Uint8Array.from([...PNG, 0]))
    );
    for (const entry of manifest)
      expect(existsSync(path.join(base, entry))).toBe(true);
  });

  it('replays account changes whose audit write failed (selected by row comparison)', async () => {
    const adminLogin = await login(
      liveApp,
      DRILL_ACCOUNTS.adminAlpha,
      'drill-alpha',
      newAdminKey
    );
    // The audit sink is down: writes fail, and both services swallow it.
    live.exec(
      "CREATE TRIGGER drill_audit_down BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT, 'audit down'); END"
    );
    const key2 = makeDerivedKey();
    let fresh = '';
    try {
      const change = await liveApp.request(`${ORIGIN}/v2/auth/password`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: adminLogin,
          origin: ORIGIN,
        },
        body: JSON.stringify({
          currentDerivedKey: newAdminKey,
          algorithm: ARGON2ID_ALGORITHM,
          salt: makeVerifierSalt(),
          params: { ...ARGON2ID_PARAMS },
          derivedKey: key2,
        }),
      });
      expect(change.status).toBe(200);
      fresh = (change.headers.get('set-cookie') ?? '').split(';')[0]!;
      const revoke = await liveApp.request(
        `${ORIGIN}/v2/users/${ids.editorAlpha}`,
        {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            cookie: fresh,
            origin: ORIGIN,
          },
          body: JSON.stringify({ role: 'viewer' }),
        }
      );
      expect(revoke.status).toBe(200);
    } finally {
      live.exec('DROP TRIGGER drill_audit_down');
    }
    const auditMax = (
      live
        .prepare('SELECT coalesce(max(id), 0) AS m FROM audit_entries')
        .get() as { m: number }
    ).m;

    const { db, uploads } = restore('unaudited', true);
    const app = await buildApp(db, uploads);
    const loginAdmin = (key: string) =>
      app.request(`${ORIGIN}/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: DRILL_ACCOUNTS.adminAlpha,
          derivedKey: key,
          communitySlug: 'drill-alpha',
        }),
      });
    // (The restored state is older: the backup-time password would still work;
    // not exercised here because serving writes audit rows before the replay.)
    // Nothing is audited after auditMax, yet the replay restores the newer state.
    const { replayed } = replayAccountChanges(live, db, auditMax);
    expect(replayed).toEqual(
      expect.arrayContaining([ids.adminAlpha, ids.editorAlpha])
    );
    expect((await loginAdmin(DRILL_KEY)).status).toBe(401);
    expect((await loginAdmin(newAdminKey)).status).toBe(401);
    expect((await loginAdmin(key2)).status).toBe(200);
    expect(
      db.prepare('SELECT role FROM users WHERE id = ?').get(ids.editorAlpha)
    ).toEqual({ role: 'viewer' });
  });

  it('releases identifiers held by accounts deleted after the backup, in the same transaction', () => {
    const { db } = restore('deleted', true);
    // Restored copy of an account that the live system deleted after the backup.
    db.prepare(
      "INSERT INTO users (id, email, username, username_normalized, email_normalized, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at) VALUES (900, 'dead@alpha.drill.test', 'dead-name', 'dead-name', 'dead@alpha.drill.test', 'D', 'D', 'viewer', ?, 1, 'x', 1, 1)"
    ).run(ids.alpha);
    // A surviving account took the deleted account's username in the live DB.
    const orig = live
      .prepare('SELECT username, username_normalized FROM users WHERE id = ?')
      .get(ids.viewerAlpha) as Record<string, string>;
    live
      .prepare(
        "UPDATE users SET username = 'dead-name', username_normalized = 'dead-name' WHERE id = ?"
      )
      .run(ids.viewerAlpha);
    try {
      const { replayed, removed } = replayAccountChanges(live, db, auditMarker);
      expect(removed).toContain(900);
      expect(replayed).toContain(ids.viewerAlpha);
      expect(
        db
          .prepare('SELECT username FROM users WHERE id = ?')
          .get(ids.viewerAlpha)
      ).toEqual({ username: 'dead-name' });
      const dead = db
        .prepare('SELECT username, is_active FROM users WHERE id = 900')
        .get() as { username: string; is_active: number };
      expect(dead.is_active).toBe(0);
      expect(dead.username).toMatch(/^restore-removed /);
    } finally {
      live
        .prepare(
          'UPDATE users SET username = ?, username_normalized = ? WHERE id = ?'
        )
        .run(orig.username, orig.username_normalized, ids.viewerAlpha);
    }
  });

  it('refuses a replay when an id names a different account, changing nothing', () => {
    const { db } = restore('reused-id', true);
    db.prepare(
      'UPDATE users SET created_at = created_at - 12345 WHERE id = ?'
    ).run(ids.viewerAlpha);
    const before = snapshotSqlite(db);
    expect(() => replayAccountChanges(live, db, auditMarker)).toThrow(
      new RegExp(`user ids ${ids.viewerAlpha}\\b.*no account rows were changed`)
    );
    expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
  });

  it('refuses a frozen database of an unrelated lineage even when (id, created_at, community_id) collide', async () => {
    const { db } = restore('lineage', true);
    // A different lineage seeded identically: same ids, created_at and
    // community ids, but none of the audit history of the restored backup.
    const other = new Sqlite(':memory:');
    openApps.push(other);
    other.pragma('foreign_keys = ON');
    migrate(drizzle(other), { migrationsFolder: 'src/db/migrations' });
    await seedDrillDataset(drizzle(other));
    const before = snapshotSqlite(db);
    expect(() => replayAccountChanges(other, db, 0)).toThrow(
      /unrelated lineage.*No account rows were changed/
    );
    expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
    // The documented, dangerous override skips only the lineage check.
    expect(
      replayAccountChanges(other, db, 0, { allowUnrelatedLineage: true })
        .lineage
    ).toBe('skipped');
  });

  it('refuses when a restored community differs in the frozen database', () => {
    const { db } = restore('lineage-community', true);
    db.prepare('UPDATE communities SET slug = ? WHERE id = ?').run(
      'renamed',
      ids.alpha
    );
    const before = snapshotSqlite(db);
    expect(() => replayAccountChanges(live, db, auditMarker)).toThrow(
      new RegExp(`community ${ids.alpha} .*differs`)
    );
    expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
  });

  it('accepts a true ancestor and reports the lineage as verified', () => {
    const { db } = restore('lineage-ok', true);
    expect(replayAccountChanges(live, db, auditMarker).lineage).toBe(
      'verified'
    );
  });

  it('refuses an audit-empty restored backup even when the user tuples collide', async () => {
    const { db } = restore('lineage-empty', true);
    db.prepare('DELETE FROM audit_entries').run();
    const other = new Sqlite(':memory:');
    openApps.push(other);
    other.pragma('foreign_keys = ON');
    migrate(drizzle(other), { migrationsFolder: 'src/db/migrations' });
    await seedDrillDataset(drizzle(other));
    const before = snapshotSqlite(db);
    expect(() => replayAccountChanges(other, db, 0)).toThrow(
      /no audit entries.*No account rows were changed/
    );
    expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
  });

  it('still verifies a genuine ancestor after the scheduled ip/user-agent scrub', () => {
    const { db } = restore('lineage-scrub', true);
    const saved = live
      .prepare('SELECT id, ip_address, user_agent FROM audit_entries')
      .all() as Array<{
      id: number;
      ip_address: string | null;
      user_agent: string | null;
    }>;
    live
      .prepare('UPDATE audit_entries SET ip_address = NULL, user_agent = NULL')
      .run();
    try {
      expect(replayAccountChanges(live, db, auditMarker).lineage).toBe(
        'verified'
      );
    } finally {
      const put = live.prepare(
        'UPDATE audit_entries SET ip_address = ?, user_agent = ? WHERE id = ?'
      );
      for (const r of saved) put.run(r.ip_address, r.user_agent, r.id);
    }
  });

  it('a steward removed after the backup cannot request withdrawal/erasure after the replay', async () => {
    const { db } = restore('steward', true);
    const repo = new CommunitySovereigntyRepository(drizzle(db));
    // Restored backup: the steward designation is still there (revival hazard).
    expect(
      await repo.findStewardDesignation(ids.viewerAlpha, {
        communityId: ids.alpha,
      })
    ).not.toBeNull();
    const result = replayAccountChanges(live, db, auditMarker);
    expect(result.reconciled.community_stewards).toMatchObject({
      copied: 0,
      skipped: 0,
    });
    expect(
      await repo.findStewardDesignation(ids.viewerAlpha, {
        communityId: ids.alpha,
      })
    ).toBeNull();
  });

  it('reconciles sovereignty requests, archive custody, bootstrap and throttle from the frozen database', () => {
    const { db } = restore('authority', true);
    const result = replayAccountChanges(live, db, auditMarker);
    expect(
      db.prepare('SELECT state FROM community_sovereignty_requests').get()
    ).toEqual({ state: 'cancelled' });
    expect(result.reconciled.community_sovereignty_requests).toMatchObject({
      copied: 1,
      skipped: 0,
    });
    expect(
      db.prepare('SELECT status FROM community_archive_custody').get()
    ).toEqual({
      status: 'destroyed',
    });
    expect(
      db.prepare('SELECT admin_user_id FROM installation_bootstrap').get()
    ).toEqual({
      admin_user_id: null,
    });
    expect(
      db
        .prepare('SELECT blocked_until FROM auth_throttle WHERE key = ?')
        .get('drill-throttle')
    ).not.toBeUndefined();
  });

  it('reconciles community enable flags from the frozen database', () => {
    const { db } = restore('community-flags', true);
    live
      .prepare('UPDATE communities SET is_active = 0 WHERE id = ?')
      .run(ids.beta);
    try {
      const result = replayAccountChanges(live, db, auditMarker);
      expect(result.communitiesUpdated).toEqual([ids.beta]);
      expect(
        db
          .prepare('SELECT is_active FROM communities WHERE id = ?')
          .get(ids.beta)
      ).toEqual({ is_active: 0 });
    } finally {
      live
        .prepare('UPDATE communities SET is_active = 1 WHERE id = ?')
        .run(ids.beta);
    }
  });

  it('purges password-reset/remember tokens and export tokens on restore', () => {
    const { db } = restore('credentials-purge', false);
    expect(
      db
        .prepare('SELECT reset_password_token AS t FROM users WHERE id = ?')
        .get(ids.viewerAlpha)
    ).toEqual({ t: 'reset-token-sentinel' });
    expect(db.prepare('SELECT count(*) AS n FROM export_tokens').get()).toEqual(
      { n: 1 }
    );
    const purge = applyPostRestoreSqlite(db);
    expect(purge.resetTokensCleared).toBeGreaterThan(0);
    expect(purge.exportTokensDeleted).toBe(1);
    expect(
      db
        .prepare(
          'SELECT reset_password_token AS t, remember_created_at AS r FROM users WHERE id = ?'
        )
        .get(ids.viewerAlpha)
    ).toEqual({ t: null, r: null });
  });

  it('skips authority rows of a community created after the backup instead of failing the replay', () => {
    const { db } = restore('late-community', true);
    const now = Date.now();
    const lateId = Number(
      live
        .prepare(
          "INSERT INTO communities (name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES ('Late', 'late-community', 'en', 0, 1, ?, ?)"
        )
        .run(now, now).lastInsertRowid
    );
    live
      .prepare(
        'INSERT INTO community_stewards (community_id, user_id, designated_by, designated_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(lateId, ids.viewerAlpha, ids.adminAlpha, now, now);
    live
      .prepare(
        "INSERT INTO community_sovereignty_requests (id, community_id, kind, state, initiated_by, initiated_by_role, requested_at, notice_ends_at, updated_at) VALUES ('req-late', ?, 'withdrawal', 'notice', ?, 'admin', ?, ?, ?)"
      )
      .run(lateId, ids.adminAlpha, now, now + 86_400_000, now);
    live
      .prepare(
        "INSERT INTO community_archive_custody (community_id, custodian_type, custodian_user_id, status, retention_until, created_at, updated_at) VALUES (?, 'steward', ?, 'held', ?, ?, ?)"
      )
      .run(lateId, ids.viewerAlpha, now + 86_400_000, now, now);
    live
      .prepare(
        "INSERT INTO auth_throttle (key, kind, community_id, failures, window_started_at) VALUES ('late-throttle', 'account', ?, 1, ?)"
      )
      .run(lateId, now);
    try {
      const result = replayAccountChanges(live, db, auditMarker);
      expect(result.reconciled.community_stewards).toMatchObject({
        copied: 0,
        skipped: 1,
      });
      expect(result.reconciled.community_sovereignty_requests).toMatchObject({
        copied: 1,
        skipped: 1,
      });
      expect(result.reconciled.community_archive_custody).toMatchObject({
        copied: 1,
        skipped: 1,
      });
      expect(result.reconciled.auth_throttle.skipped).toBe(1);
      // The replay still applied the account changes (the viewer is disabled again).
      expect(
        db
          .prepare('SELECT is_active FROM users WHERE id = ?')
          .get(ids.viewerAlpha)
      ).toEqual({ is_active: 0 });
    } finally {
      live
        .prepare('DELETE FROM community_stewards WHERE community_id = ?')
        .run(lateId);
      live
        .prepare(
          'DELETE FROM community_sovereignty_requests WHERE community_id = ?'
        )
        .run(lateId);
      live
        .prepare('DELETE FROM community_archive_custody WHERE community_id = ?')
        .run(lateId);
      live
        .prepare('DELETE FROM auth_throttle WHERE community_id = ?')
        .run(lateId);
      live.prepare('DELETE FROM communities WHERE id = ?').run(lateId);
    }
  });

  it('keeps a pending request whose initiator was created after the backup, with the actor reference nulled', () => {
    const { db } = restore('late-actor', true);
    const now = Date.now();
    const lateUser = Number(
      live
        .prepare(
          "INSERT INTO users (email, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at) VALUES ('late-actor@alpha.drill.test', 'L', 'A', 'admin', ?, 1, 'x', ?, ?)"
        )
        .run(ids.alpha, now, now).lastInsertRowid
    );
    live
      .prepare(
        "INSERT INTO community_sovereignty_requests (id, community_id, kind, state, initiated_by, initiated_by_role, requested_at, updated_at) VALUES ('req-actor', ?, 'erasure', 'requested', ?, 'admin', ?, ?)"
      )
      .run(ids.alpha, lateUser, now, now);
    try {
      const result = replayAccountChanges(live, db, auditMarker);
      expect(
        result.reconciled.community_sovereignty_requests.actorsNulled
      ).toBe(1);
      expect(
        db
          .prepare(
            "SELECT community_id, state, initiated_by FROM community_sovereignty_requests WHERE id = 'req-actor'"
          )
          .get()
      ).toEqual({
        community_id: ids.alpha,
        state: 'requested',
        initiated_by: null,
      });
    } finally {
      live
        .prepare(
          "DELETE FROM community_sovereignty_requests WHERE id = 'req-actor'"
        )
        .run();
      live.prepare('DELETE FROM users WHERE id = ?').run(lateUser);
    }
  });

  it('a community claimed after the backup is not claimable again after the replay', () => {
    const { db } = restore('claim-history', true);
    const now = Date.now();
    // An empty community present in the backup and live (claimable at backup time).
    for (const target of [live, db])
      target
        .prepare(
          "INSERT INTO communities (id, name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES (777, 'claimme', 'claimme', 'en', 0, 1, ?, ?)"
        )
        .run(1, 1);
    const claimable = (target: Sqlite.Database) =>
      (
        drizzle(target).get(
          sql`select ${communityUnclaimedAndEmptySql(777)} as v`
        ) as { v: number }
      ).v;
    // After the backup the community is claimed live: token consumed + audit.
    live
      .prepare(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at, consumed_at) VALUES (777, 'claimed-hash', ?, ?, ?, ?)"
      )
      .run(ids.adminAlpha, now - 1000, now + 3600_000, now);
    live
      .prepare(
        "INSERT INTO audit_entries (community_id, actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (777, ?, 'claim_token.consume', 'claim_token', '[]', 'success', ?)"
      )
      .run(ids.adminAlpha, now);
    try {
      expect(claimable(db)).toBe(1); // hazard: the restored copy looks unclaimed
      replayAccountChanges(live, db, auditMarker);
      expect(claimable(db)).toBe(0);
    } finally {
      live.prepare('DELETE FROM claim_tokens WHERE community_id = 777').run();
      live.prepare('DELETE FROM audit_entries WHERE community_id = 777').run();
      live.prepare('DELETE FROM communities WHERE id = 777').run();
    }
  });

  // Claim history written after the backup by an account the backup has no
  // row for (created after the backup).
  const CLAIMED = 780;
  const LATE_CLAIMED = 781; // created after the backup as well
  const claimable = (target: Sqlite.Database, communityId: number) =>
    (
      drizzle(target).get(
        sql`select ${communityUnclaimedAndEmptySql(communityId)} as v`
      ) as { v: number }
    ).v;
  /** An unclaimed empty community; `name` equals `slug`, as the writer requires. */
  const addCommunity = (
    target: Sqlite.Database,
    id: number | bigint,
    slug: string = `claimed-${id}`
  ) =>
    target
      .prepare(
        "INSERT INTO communities (id, name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES (?, ?, ?, 'en', 0, 1, 1, 1)"
      )
      .run(id, slug, slug);
  /** A claim by a new account: the consumed token, a sibling token the same account issued (superseded), and the audit entry. */
  const claimAfterBackup = (communityId: number) => {
    const now = Date.now();
    const claimant = Number(
      live
        .prepare(
          "INSERT INTO users (email, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at) VALUES (?, 'Late', 'Claimant', 'admin', ?, 1, 'x', ?, ?)"
        )
        .run(`late-claimant-${communityId}@drill.test`, communityId, now, now)
        .lastInsertRowid
    );
    live
      .prepare(
        'INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at, consumed_at, consumed_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        communityId,
        `late-claim-hash-${communityId}`,
        ids.adminAlpha,
        now - 2000,
        now + 3600_000,
        now,
        claimant
      );
    live
      .prepare(
        'INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at, superseded_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        communityId,
        `late-sibling-hash-${communityId}`,
        claimant,
        now - 1000,
        now + 3600_000,
        now
      );
    const auditId = Number(
      live
        .prepare(
          "INSERT INTO audit_entries (community_id, actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, ?, 'claim_token.consume', 'claim_token', '[]', 'success', ?)"
        )
        .run(communityId, claimant, now).lastInsertRowid
    );
    return { claimant, auditId };
  };
  /** Removes the claim fixtures and the community itself from the live database. */
  const removeClaim = (communityId: number) => {
    live
      .prepare('DELETE FROM audit_entries WHERE community_id = ?')
      .run(communityId);
    live
      .prepare('DELETE FROM claim_tokens WHERE community_id = ?')
      .run(communityId);
    live.prepare('DELETE FROM users WHERE community_id = ?').run(communityId);
    live.prepare('DELETE FROM communities WHERE id = ?').run(communityId);
  };
  /** Operator step: re-create a missing row (account, community) from the frozen database. */
  const recreate = (
    db: Sqlite.Database,
    table: 'users' | 'communities',
    id: number
  ) => {
    const row = live
      .prepare(`SELECT * FROM ${table} WHERE id = ?`)
      .get(id) as Record<string, unknown>;
    const cols = Object.keys(row);
    db.prepare(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => '@' + c).join(', ')})`
    ).run(row);
  };

  it('keeps claim history of an account created after the backup with its references nulled and counted, and a rerun restores them once the account exists', () => {
    const { db } = restore('claim-actor', true);
    // The late community's claim entry is older than the copied one.
    const setup = () => {
      addCommunity(live, LATE_CLAIMED);
      claimAfterBackup(LATE_CLAIMED);
      addCommunity(live, CLAIMED);
      addCommunity(db, CLAIMED);
      return claimAfterBackup(CLAIMED);
    };
    try {
      const { claimant, auditId } = setup();
      // First replay: the evidence is copied and every reference to an
      // account with no restored row is nulled. claim_tokens also copies the
      // seeded token, consumed after the backup in beforeAll.
      const first = replayAccountChanges(live, db, auditMarker);
      expect(first.lineage).toBe('verified');
      expect(first.reconciled.claim_tokens).toEqual({
        copied: 3,
        skipped: 2,
        actorsNulled: 2,
      });
      expect(first.reconciled.claim_audit).toEqual({
        copied: 1,
        skipped: 1,
        actorsNulled: 1,
      });
      expect(
        db
          .prepare(
            'SELECT issued_by, consumed_by FROM claim_tokens WHERE community_id = ? ORDER BY id'
          )
          .all(CLAIMED)
      ).toEqual([
        { issued_by: ids.adminAlpha, consumed_by: null },
        { issued_by: null, consumed_by: null },
      ]);
      expect(
        db
          .prepare(
            'SELECT count(*) AS n FROM claim_tokens WHERE community_id = ?'
          )
          .get(LATE_CLAIMED)
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare(
            'SELECT community_id, actor_id FROM audit_entries WHERE id > ?'
          )
          .all(auditMarker)
      ).toEqual([{ community_id: CLAIMED, actor_id: null }]);
      // The copy is now the newest restored audit entry.
      expect(
        db.prepare('SELECT max(id) AS m FROM audit_entries').get()
      ).toEqual({ m: auditId });
      expect(claimable(db, CLAIMED)).toBe(0);

      // Rerun while the account is still missing: accepted, nothing rewritten;
      // the late community's entry (older than the copied one) is skipped again.
      const again = replayAccountChanges(live, db, auditMarker);
      expect(again.lineage).toBe('verified');
      expect(again.reconciled.claim_audit).toEqual({
        copied: 0,
        skipped: 1,
        actorsNulled: 0,
      });

      // The operator re-creates the account from the frozen database and reruns.
      recreate(db, 'users', claimant);
      const retried = replayAccountChanges(live, db, auditMarker);
      expect(retried.lineage).toBe('verified');
      expect(retried.missing).not.toContain(claimant);
      expect(retried.reconciled.claim_audit).toEqual({
        copied: 1,
        skipped: 1,
        actorsNulled: 0,
      });
      expect(retried.reconciled.claim_tokens).toEqual({
        copied: 3,
        skipped: 2,
        actorsNulled: 0,
      });
      expect(
        db
          .prepare(
            'SELECT id, actor_id FROM audit_entries WHERE community_id = ?'
          )
          .all(CLAIMED)
      ).toEqual([{ id: auditId, actor_id: claimant }]);
      expect(
        db
          .prepare(
            'SELECT issued_by, consumed_by FROM claim_tokens WHERE community_id = ? ORDER BY id'
          )
          .all(CLAIMED)
      ).toEqual([
        { issued_by: ids.adminAlpha, consumed_by: claimant },
        { issued_by: claimant, consumed_by: null },
      ]);
      expect(claimable(db, CLAIMED)).toBe(0);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      removeClaim(CLAIMED);
      removeClaim(LATE_CLAIMED);
    }
  });

  it('restores the nulled actor on a rerun even when --after-audit-id is past the copied entry', () => {
    const { db } = restore('claim-actor-late-id', true);
    const setup = () => {
      addCommunity(live, CLAIMED);
      addCommunity(db, CLAIMED);
      return claimAfterBackup(CLAIMED);
    };
    try {
      const { claimant, auditId } = setup();
      replayAccountChanges(live, db, auditMarker);
      expect(
        db
          .prepare('SELECT actor_id FROM audit_entries WHERE id = ?')
          .get(auditId)
      ).toEqual({ actor_id: null });
      recreate(db, 'users', claimant);
      const retried = replayAccountChanges(live, db, auditId + 1000);
      expect(retried.lineage).toBe('verified');
      expect(retried.reconciled.claim_audit).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(
        db
          .prepare('SELECT id, actor_id FROM audit_entries WHERE id > ?')
          .all(auditMarker)
      ).toEqual([{ id: auditId, actor_id: claimant }]);
    } finally {
      removeClaim(CLAIMED);
    }
  });

  it('copies on a rerun the claim evidence it skipped for a community the operator has re-created', () => {
    const { db } = restore('claim-late-community', true);
    // The late community's claim entry is older than the copied one, so the
    // restored maximum has moved past it after the first replay.
    const setup = () => {
      addCommunity(live, LATE_CLAIMED);
      claimAfterBackup(LATE_CLAIMED);
      addCommunity(live, CLAIMED);
      addCommunity(db, CLAIMED);
      return claimAfterBackup(CLAIMED);
    };
    try {
      const { auditId } = setup();
      const first = replayAccountChanges(live, db, auditMarker);
      expect(first.reconciled.claim_audit).toEqual({
        copied: 1,
        skipped: 1,
        actorsNulled: 1,
      });
      expect(
        db.prepare('SELECT max(id) AS m FROM audit_entries').get()
      ).toEqual({ m: auditId });

      // The operator re-creates the community (its claimant is still missing)
      // and reruns: the evidence skipped earlier must now be copied, or the
      // community is claimable again.
      recreate(db, 'communities', LATE_CLAIMED);
      expect(claimable(db, LATE_CLAIMED)).toBe(1);
      const retried = replayAccountChanges(live, db, auditMarker);
      expect(retried.lineage).toBe('verified');
      expect(retried.reconciled.claim_audit).toEqual({
        copied: 1,
        skipped: 0,
        actorsNulled: 1,
      });
      expect(retried.reconciled.claim_tokens).toEqual({
        copied: 5,
        skipped: 0,
        actorsNulled: 4,
      });
      expect(claimable(db, LATE_CLAIMED)).toBe(0);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      removeClaim(LATE_CLAIMED);
      removeClaim(CLAIMED);
    }
  });

  it('still refuses altered audit entries when a replayed claim entry is the newest restored row', () => {
    const setup = () => {
      addCommunity(live, CLAIMED);
      return claimAfterBackup(CLAIMED);
    };
    try {
      const { auditId } = setup();
      // The newest entry no replay wrote (the backup's own newest) was altered.
      const anchor = restore('tamper-anchor', true).db;
      addCommunity(anchor, CLAIMED);
      replayAccountChanges(live, anchor, auditMarker);
      anchor
        .prepare("UPDATE audit_entries SET outcome = 'failure' WHERE id = ?")
        .run(auditMarker);
      const before = snapshotSqlite(anchor);
      expect(() => replayAccountChanges(live, anchor, auditMarker)).toThrow(
        new RegExp(
          `restored audit entry ${auditMarker} .*absent or different.*No account rows were changed`
        )
      );
      expect(diffSnapshots(before, snapshotSqlite(anchor))).toEqual([]);

      // The copied claim entry was altered on a column other than its nulled actor.
      const copied = restore('tamper-claim', true).db;
      addCommunity(copied, CLAIMED);
      replayAccountChanges(live, copied, auditMarker);
      copied
        .prepare("UPDATE audit_entries SET resource_ids = '[1]' WHERE id = ?")
        .run(auditId);
      expect(() => replayAccountChanges(live, copied, auditMarker)).toThrow(
        new RegExp(
          `newest restored audit entry ${auditId} is absent or different.*No account rows were changed`
        )
      );

      // No replay involved: an altered newest entry is refused as before.
      const plain = restore('tamper-plain', true).db;
      plain
        .prepare(
          "UPDATE audit_entries SET outcome = 'failure' WHERE id = (SELECT max(id) FROM audit_entries)"
        )
        .run();
      expect(() => replayAccountChanges(live, plain, auditMarker)).toThrow(
        /newest restored audit entry .* is absent or different.*No account rows were changed/
      );
    } finally {
      removeClaim(CLAIMED);
    }
  });

  it('does not put an actor back on a copied entry that no longer matches the frozen one', () => {
    const { db } = restore('tamper-repair', true);
    // Two claims: the older copy is altered below, the newer one stays intact.
    const setup = () => {
      addCommunity(live, LATE_CLAIMED);
      const older = claimAfterBackup(LATE_CLAIMED);
      addCommunity(live, CLAIMED);
      return { older, newer: claimAfterBackup(CLAIMED) };
    };
    try {
      const { older, newer } = setup();
      for (const id of [LATE_CLAIMED, CLAIMED]) addCommunity(db, id);
      replayAccountChanges(live, db, auditMarker);
      // The lineage rests on the intact newer copy and on the backup's own
      // newest entry, so the rerun proceeds past the altered older copy.
      db.prepare(
        "UPDATE audit_entries SET resource_ids = '[1]' WHERE id = ?"
      ).run(older.auditId);
      expect(
        db.prepare('SELECT max(id) AS m FROM audit_entries').get()
      ).toEqual({ m: newer.auditId });
      recreate(db, 'users', older.claimant);
      const retried = replayAccountChanges(live, db, auditMarker);
      expect(retried.lineage).toBe('verified');
      expect(retried.reconciled.claim_audit).toEqual({
        copied: 0,
        skipped: 0,
        actorsNulled: 0,
      });
      expect(
        db
          .prepare(
            'SELECT id, actor_id, resource_ids FROM audit_entries WHERE id = ?'
          )
          .get(older.auditId)
      ).toEqual({
        id: older.auditId,
        actor_id: null,
        resource_ids: '[1]',
      });
    } finally {
      removeClaim(LATE_CLAIMED);
      removeClaim(CLAIMED);
    }
  });

  // --allow-unrelated-lineage is the documented, dangerous way through when
  // the lineage cannot be proven. What that replay writes into the restored
  // database must not turn the next run, without the override, into a
  // verified lineage.
  const OVERRIDE = { allowUnrelatedLineage: true };
  /** A successful claim entry written by an account the backup already holds. */
  const claimByExisting = (communityId: number, actorId: number) =>
    Number(
      live
        .prepare(
          "INSERT INTO audit_entries (community_id, actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, ?, 'claim_token.consume', 'claim_token', '[]', 'success', ?)"
        )
        .run(communityId, actorId, Date.now()).lastInsertRowid
    );
  /**
   * A restored copy of CLAIMED (present in the backup) and its claim after the
   * backup: by `claimant` 'late' (an account created after the backup, so the
   * replayed copy is nulled) or 'existing' (adminAlpha: the copy carries its
   * actor).
   */
  const claimedCopy = (label: string, claimant: 'late' | 'existing') => {
    const { db } = restore(label, true);
    addCommunity(live, CLAIMED);
    addCommunity(db, CLAIMED);
    return {
      db,
      claim:
        claimant === 'late'
          ? claimAfterBackup(CLAIMED)
          : {
              claimant: ids.adminAlpha,
              auditId: claimByExisting(CLAIMED, ids.adminAlpha),
            },
    };
  };
  /** The rerun without the override is refused for `reason` and changes nothing. */
  const refusedWithoutOverride = (
    db: Sqlite.Database,
    reason: RegExp,
    why = 'rerun without the override'
  ) => {
    const before = snapshotSqlite(db);
    expect(() => replayAccountChanges(live, db, auditMarker), why).toThrow(
      reason
    );
    expect(diffSnapshots(before, snapshotSqlite(db)), why).toEqual([]);
  };
  /** Nothing is left to anchor the lineage but successful claim entries. */
  const NO_ANCHOR =
    /no audit entries besides successful claim entries.*No account rows were changed/;
  /** The backup's own newest entry (the anchor) is not the frozen one. */
  const divergentAnchor = () =>
    new RegExp(
      `restored audit entry ${auditMarker} .*absent or different.*No account rows were changed`
    );

  it.each([
    ['nulled', 'late'],
    ['with its actor', 'existing'],
  ] as const)(
    'refuses a rerun without the override when the only restored audit entries are claim copies (%s)',
    (_copy, claimant) => {
      const { db, claim } = claimedCopy(
        `lineage-claim-only-${claimant}`,
        claimant
      );
      try {
        // An audit-empty backup: a documented reason for the override.
        db.prepare('DELETE FROM audit_entries').run();
        const first = replayAccountChanges(live, db, auditMarker, OVERRIDE);
        expect(first.lineage).toBe('skipped');
        expect(first.reconciled.claim_audit).toEqual({
          copied: 1,
          skipped: 0,
          actorsNulled: claimant === 'late' ? 1 : 0,
        });
        const entries = 'SELECT id, actor_id FROM audit_entries';
        expect(db.prepare(entries).all()).toEqual([
          {
            id: claim.auditId,
            actor_id: claimant === 'late' ? null : ids.adminAlpha,
          },
        ]);
        refusedWithoutOverride(db, NO_ANCHOR);
        if (claimant === 'late') {
          // The operator re-creates the account and reruns with the override:
          // the copy now carries its actor, and still anchors nothing.
          recreate(db, 'users', claim.claimant);
          expect(
            replayAccountChanges(live, db, auditMarker, OVERRIDE).reconciled
              .claim_audit
          ).toEqual({ copied: 1, skipped: 0, actorsNulled: 0 });
          expect(db.prepare(entries).all()).toEqual([
            { id: claim.auditId, actor_id: claim.claimant },
          ]);
          refusedWithoutOverride(db, NO_ANCHOR, 'after the actor was put back');
        }
        // The override remains the only way through.
        expect(
          replayAccountChanges(live, db, auditMarker, OVERRIDE).lineage
        ).toBe('skipped');
      } finally {
        removeClaim(CLAIMED);
      }
    }
  );

  it.each([
    ['nulled', 'late'],
    ['with its actor', 'existing'],
  ] as const)(
    'still refuses the divergent backup entry under a claim copy (%s)',
    (_copy, claimant) => {
      const { db, claim } = claimedCopy(
        `lineage-claim-anchor-${claimant}`,
        claimant
      );
      try {
        // The backup's own newest entry is not the frozen database's (another
        // lineage reusing the id): only the override replays past it, and the
        // claim entry it copies becomes the newest restored one.
        db.prepare(
          "UPDATE audit_entries SET outcome = 'failure' WHERE id = ?"
        ).run(auditMarker);
        replayAccountChanges(live, db, auditMarker, OVERRIDE);
        expect(
          db.prepare('SELECT max(id) AS m FROM audit_entries').get()
        ).toEqual({ m: claim.auditId });
        refusedWithoutOverride(db, divergentAnchor());
        if (claimant === 'late') {
          recreate(db, 'users', claim.claimant);
          replayAccountChanges(live, db, auditMarker, OVERRIDE);
          expect(
            db
              .prepare('SELECT id, actor_id FROM audit_entries WHERE id = ?')
              .get(claim.auditId)
          ).toEqual({ id: claim.auditId, actor_id: claim.claimant });
        }
        // The copy matches the frozen database exactly, so only the anchor
        // (the backup's own newest entry) can refuse it.
        refusedWithoutOverride(db, divergentAnchor());
      } finally {
        removeClaim(CLAIMED);
      }
    }
  );

  it('accepts the communities deprovisioned after the backup and replays the other communities as before', async () => {
    const { db } = restore('lineage-deprovisioned', true);
    const EMPTY = 782;
    const SUFFIXED = 783; // its base tombstone slug is taken by a legacy community
    const SUPER = 784;
    const legacy = `deprovisioned-${SUFFIXED}`;
    const now = Date.now();
    // Two empty unclaimed communities of the backup, and the super admin who
    // deprovisions them.
    for (const target of [live, db]) {
      addCommunity(target, EMPTY);
      addCommunity(target, SUFFIXED);
      target
        .prepare(
          "INSERT INTO users (id, email, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at) VALUES (?, 'drill-super@drill.test', 'S', 'A', 'super_admin', NULL, 1, 'x', ?, ?)"
        )
        .run(SUPER, now, now);
    }
    try {
      live
        .prepare(
          "INSERT INTO communities (name, slug, locale, public_stories, is_active, created_at, updated_at) VALUES (?, ?, 'en', 0, 1, ?, ?)"
        )
        .run(legacy, legacy, now, now);
      const repository = new AdminRepository(drizzle(live));
      const deprovision = (communityId: number) =>
        repository.deprovisionCommunityAtomically({
          actorId: SUPER,
          communityId,
          now: new Date(),
        });
      // The real path (admin.repository.ts deprovisionCommunityAtomically).
      expect(await deprovision(EMPTY)).toEqual({ outcome: 'deprovisioned' });
      expect(await deprovision(SUFFIXED)).toEqual({
        outcome: 'deprovisioned',
      });
      const slugs = `SELECT id, slug FROM communities WHERE id IN (${EMPTY}, ${SUFFIXED}) ORDER BY id`;
      expect(live.prepare(slugs).all()).toEqual([
        { id: EMPTY, slug: `deprovisioned-${EMPTY}` },
        { id: SUFFIXED, slug: `${legacy}-2` },
      ]);
      expect(db.prepare(slugs).all()).toEqual([
        { id: EMPTY, slug: `claimed-${EMPTY}` },
        { id: SUFFIXED, slug: `claimed-${SUFFIXED}` },
      ]);

      const result = replayAccountChanges(live, db, auditMarker);
      expect(result.lineage).toBe('verified');
      // The account and authority changes of the other communities replay as
      // before.
      expect(result.replayed).toEqual(
        expect.arrayContaining([ids.viewerAlpha, ids.adminAlpha])
      );
      expect(
        db
          .prepare('SELECT is_active FROM users WHERE id = ?')
          .get(ids.viewerAlpha)
      ).toEqual({ is_active: 0 });
      expect(result.reconciled.community_sovereignty_requests).toMatchObject({
        copied: 1,
        skipped: 0,
      });
      expect(result.reconciled.community_stewards).toMatchObject({
        copied: 0,
        skipped: 0,
      });
      // The deprovisioning itself (the withdrawal flags) is replayed too,
      // and nothing else in the communities changed.
      expect(result.communitiesUpdated).toEqual([EMPTY, SUFFIXED]);
      const flags =
        'SELECT id, is_active, deprovisioned_at FROM communities WHERE id IN (?, ?) ORDER BY id';
      expect(db.prepare(flags).all(EMPTY, SUFFIXED)).toEqual(
        live.prepare(flags).all(EMPTY, SUFFIXED)
      );
      // So is each tombstone slug.
      expect(db.prepare(slugs).all()).toEqual(live.prepare(slugs).all());
    } finally {
      live
        .prepare(
          "DELETE FROM audit_entries WHERE action = 'system.community.deprovision'"
        )
        .run();
      live.prepare('DELETE FROM users WHERE id = ?').run(SUPER);
      live
        .prepare('DELETE FROM communities WHERE id IN (?, ?) OR slug = ?')
        .run(EMPTY, SUFFIXED, legacy);
    }
  });

  it('refuses a changed community slug that is not a recorded deprovision', () => {
    const { db } = restore('lineage-deprovision-forged', true);
    const saved = live
      .prepare(
        'SELECT slug, is_active, deprovisioned_at, created_at FROM communities WHERE id = ?'
      )
      .get(ids.beta) as {
      slug: string;
      is_active: number;
      deprovisioned_at: number | null;
      created_at: number;
    };
    const base = `deprovisioned-${ids.beta}`;
    const now = Date.now();
    const restoreBeta = () => {
      live
        .prepare(
          'UPDATE communities SET slug = ?, is_active = ?, deprovisioned_at = ?, created_at = ? WHERE id = ?'
        )
        .run(
          saved.slug,
          saved.is_active,
          saved.deprovisioned_at,
          saved.created_at,
          ids.beta
        );
      live
        .prepare(
          "DELETE FROM audit_entries WHERE action = 'system.community.deprovision'"
        )
        .run();
    };
    /** How the frozen database holds beta: its row, and a deprovision audit entry if any. */
    const frozenHolds = (
      slug: string,
      isActive: number,
      deprovisionedAt: number | null,
      entry?: [outcome: string, resourceType: string, resourceIds: string],
      // Where the entry departs from the one the writer records with the tombstone.
      apart?: { createdAt?: number; communityId?: number }
    ) => {
      live
        .prepare(
          'UPDATE communities SET slug = ?, is_active = ?, deprovisioned_at = ?, created_at = ? WHERE id = ?'
        )
        .run(slug, isActive, deprovisionedAt, saved.created_at, ids.beta);
      if (entry)
        live
          .prepare(
            "INSERT INTO audit_entries (community_id, actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, ?, 'system.community.deprovision', ?, ?, ?, ?)"
          )
          .run(
            apart?.communityId ?? null,
            ids.adminAlpha,
            entry[1],
            entry[2],
            entry[0],
            apart?.createdAt ?? now
          );
    };
    /** The entry deprovisionCommunityAtomically records, at `now`. */
    const valid: [string, string, string] = [
      'success',
      'system',
      JSON.stringify([ids.beta]),
    ];
    const recorded = (slug = base) => frozenHolds(slug, 0, now, valid);
    /** Each leaves out or forges one mark of the recorded deprovision. */
    const forgeries: Array<[string, () => void]> = [
      [
        'a renamed, still active community',
        () => frozenHolds('renamed', 1, null),
      ],
      ['a tombstone without its audit entry', () => frozenHolds(base, 0, now)],
      [
        'a tombstone whose deprovision was refused',
        () =>
          frozenHolds(base, 0, now, [
            'failure',
            'system',
            JSON.stringify([ids.beta]),
          ]),
      ],
      [
        'a tombstone whose entry is not a system entry',
        () =>
          frozenHolds(base, 0, now, [
            'success',
            'community',
            JSON.stringify([ids.beta]),
          ]),
      ],
      [
        'a tombstone whose entry names another community',
        () =>
          frozenHolds(base, 0, now, [
            'success',
            'system',
            JSON.stringify([ids.alpha]),
          ]),
      ],
      [
        'a tombstone whose entry is unreadable',
        () => frozenHolds(base, 0, now, ['success', 'system', '[not json']),
      ],
      // The entry is written in the same atomic unit as the tombstone, with the
      // same clock reading: an entry that merely names the community is not proof.
      [
        'a tombstone re-stamped after its deprovision was recorded (a stale entry)',
        () => frozenHolds(base, 0, now + 1, valid, { createdAt: now }),
      ],
      [
        'a tombstone whose entry is recorded at another time than deprovisioned_at',
        () => frozenHolds(base, 0, now, valid, { createdAt: now - 1 }),
      ],
      [
        'a tombstone whose entry names it among other communities',
        () =>
          frozenHolds(base, 0, now, [
            'success',
            'system',
            JSON.stringify([ids.beta, ids.alpha]),
          ]),
      ],
      [
        'a tombstone whose entry names it among other communities, last',
        () =>
          frozenHolds(base, 0, now, [
            'success',
            'system',
            JSON.stringify([ids.alpha, ids.beta]),
          ]),
      ],
      [
        'a tombstone whose entry is filed under a community, not at system level',
        () => frozenHolds(base, 0, now, valid, { communityId: ids.beta }),
      ],
      [
        'a tombstone whose entry names it without the array the writer writes',
        () =>
          frozenHolds(base, 0, now, ['success', 'system', String(ids.beta)]),
      ],
      ['a tombstone slug of another id', () => recorded(`${base}0`)],
      [
        'a tombstone slug with a suffix that is not a number',
        () => recorded(`${base}-x`),
      ],
      // The writer takes the first free candidate: the bare slug, else -2..-100.
      ...['-0', '-1', '-01', '-02', '-101'].map(
        (suffix): [string, () => void] => [
          `a tombstone slug with the suffix ${suffix}, which the writer never writes`,
          () => recorded(`${base}${suffix}`),
        ]
      ),
      [
        'a tombstone slug on an active community',
        () =>
          frozenHolds(base, 1, now, [
            'success',
            'system',
            JSON.stringify([ids.beta]),
          ]),
      ],
      [
        'a tombstone slug without the deprovision mark',
        () =>
          frozenHolds(base, 0, null, [
            'success',
            'system',
            JSON.stringify([ids.beta]),
          ]),
      ],
      [
        'a recorded deprovision of a community with another created_at',
        () => {
          recorded();
          live
            .prepare(
              'UPDATE communities SET created_at = created_at + 1 WHERE id = ?'
            )
            .run(ids.beta);
        },
      ],
    ];
    const differs = new RegExp(
      `community ${ids.beta} .*differs.*No account rows were changed`
    );
    try {
      for (const [forgery, forge] of forgeries) {
        forge();
        try {
          refusedWithoutOverride(db, differs, forgery);
        } finally {
          restoreBeta();
        }
      }
      // The marks on the restored side alone prove nothing either.
      db.prepare(
        'UPDATE communities SET slug = ?, is_active = 0, deprovisioned_at = ? WHERE id = ?'
      ).run(base, now, ids.beta);
      refusedWithoutOverride(
        db,
        differs,
        'a restored community that merely looks deprovisioned'
      );
      db.prepare(
        'UPDATE communities SET slug = ?, is_active = 1, deprovisioned_at = NULL WHERE id = ?'
      ).run(saved.slug, ids.beta);
      // Control: the same tombstone is accepted once its entry is recorded,
      // with every slug the writer can produce at the bounds, each on a fresh
      // restored copy.
      for (const slug of [base, `${base}-2`, `${base}-100`]) {
        const fresh = restore(`lineage-deprovision-ok-${slug}`, true).db;
        recorded(slug);
        expect(
          replayAccountChanges(live, fresh, auditMarker).lineage,
          slug
        ).toBe('verified');
        restoreBeta();
      }
    } finally {
      restoreBeta();
    }
  });

  it('refuses a tombstone whose audit entry is recorded one integer after deprovisioned_at, both beyond 2^53', () => {
    const { db } = restore('lineage-deprovision-int64', true);
    const saved = live
      .prepare(
        'SELECT slug, is_active, deprovisioned_at FROM communities WHERE id = ?'
      )
      .get(ids.beta) as {
      slug: string;
      is_active: number;
      deprovisioned_at: number | null;
    };
    const base = `deprovisioned-${ids.beta}`;
    const T = 9007199254740992n; // 2^53: as a number, T and T + 1n are one value
    /** The frozen database holds beta as a tombstone stamped `at`, its entry recorded at `entryAt`. */
    const holds = (at: bigint, entryAt: bigint) => {
      live
        .prepare(
          'UPDATE communities SET slug = ?, is_active = 0, deprovisioned_at = ? WHERE id = ?'
        )
        .run(base, at, ids.beta);
      live
        .prepare(
          "INSERT INTO audit_entries (community_id, actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (NULL, ?, 'system.community.deprovision', 'system', ?, 'success', ?)"
        )
        .run(ids.adminAlpha, JSON.stringify([ids.beta]), entryAt);
    };
    const restoreBeta = () => {
      live
        .prepare(
          'UPDATE communities SET slug = ?, is_active = ?, deprovisioned_at = ? WHERE id = ?'
        )
        .run(saved.slug, saved.is_active, saved.deprovisioned_at, ids.beta);
      live
        .prepare(
          "DELETE FROM audit_entries WHERE action = 'system.community.deprovision'"
        )
        .run();
    };
    try {
      holds(T, T + 1n);
      refusedWithoutOverride(
        db,
        new RegExp(
          `community ${ids.beta} .*differs.*No account rows were changed`
        ),
        'an entry recorded one integer after deprovisioned_at'
      );
      // Control: the same integers, the entry recorded at deprovisioned_at,
      // are the recorded deprovision.
      restoreBeta();
      holds(T, T);
      expect(replayAccountChanges(live, db, auditMarker).lineage).toBe(
        'verified'
      );
    } finally {
      restoreBeta();
    }
  });

  it('refuses a newest audit entry whose created_at differs by one integer beyond 2^53', () => {
    const { db } = restore('lineage-audit-int64', true);
    const saved = (
      live
        .prepare('SELECT created_at FROM audit_entries WHERE id = ?')
        .get(auditMarker) as { created_at: number }
    ).created_at;
    const T = 9007199254740992n;
    db.prepare('UPDATE audit_entries SET created_at = ? WHERE id = ?').run(
      T,
      auditMarker
    );
    live
      .prepare('UPDATE audit_entries SET created_at = ? WHERE id = ?')
      .run(T + 1n, auditMarker);
    try {
      refusedWithoutOverride(
        db,
        /newest restored audit entry .*absent or different.*No account rows were changed/,
        'a newest audit entry one integer apart'
      );
    } finally {
      live
        .prepare('UPDATE audit_entries SET created_at = ? WHERE id = ?')
        .run(saved, auditMarker);
    }
  });

  it('refuses an id whose created_at differs by one integer beyond 2^53, even under the override', () => {
    const { db } = restore('lineage-user-int64', true);
    const saved = (
      live
        .prepare('SELECT created_at FROM users WHERE id = ?')
        .get(ids.viewerAlpha) as { created_at: number }
    ).created_at;
    const T = 9007199254740992n;
    db.prepare('UPDATE users SET created_at = ? WHERE id = ?').run(
      T,
      ids.viewerAlpha
    );
    live
      .prepare('UPDATE users SET created_at = ? WHERE id = ?')
      .run(T + 1n, ids.viewerAlpha);
    try {
      const before = snapshotSqlite(db);
      expect(() =>
        replayAccountChanges(live, db, auditMarker, OVERRIDE)
      ).toThrow(/name different accounts.*no account rows were changed/);
      expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
    } finally {
      live
        .prepare('UPDATE users SET created_at = ? WHERE id = ?')
        .run(saved, ids.viewerAlpha);
    }
  });

  // A community deprovisioned since the backup through the real writer
  // (admin.repository.ts deprovisionCommunityAtomically): deactivated, stamped,
  // renamed to its tombstone slug and audited, which frees the slug it had at
  // backup time.
  const SUPER = 787; // the super admin the writer requires, in both databases
  const addSuperAdmin = (target: Sqlite.Database) =>
    target
      .prepare(
        "INSERT INTO users (id, email, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at) VALUES (?, 'drill-super@drill.test', 'S', 'A', 'super_admin', NULL, 1, 'x', 1, 1)"
      )
      .run(SUPER);
  const deprovision = (communityId: number) =>
    new AdminRepository(drizzle(live)).deprovisionCommunityAtomically({
      actorId: SUPER,
      communityId,
      now: new Date(),
    });
  const communitySlugs = (target: Sqlite.Database, ...ids: number[]) =>
    target
      .prepare(
        `SELECT id, slug FROM communities WHERE id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`
      )
      .all(...ids);
  /** Removes what the tests below add to the frozen database. */
  const removeDeprovisionFixtures = (...communityIds: number[]) => {
    live
      .prepare(
        "DELETE FROM audit_entries WHERE action = 'system.community.deprovision'"
      )
      .run();
    live.prepare('DELETE FROM users WHERE id = ?').run(SUPER);
    live
      .prepare(
        `DELETE FROM communities WHERE id IN (${communityIds.map(() => '?').join(', ')})`
      )
      .run(...communityIds);
  };

  it('copies the tombstone slug of a community deprovisioned after the backup, so a community that since took the freed slug can be re-created', async () => {
    const { db } = restore('lineage-slug-reuse', true);
    const DEPROVISIONED = 785;
    const SUCCESSOR = 786; // created after the backup under the freed slug
    const freed = `claimed-${DEPROVISIONED}`;
    for (const target of [live, db]) {
      addCommunity(target, DEPROVISIONED);
      addSuperAdmin(target);
    }
    try {
      expect(await deprovision(DEPROVISIONED)).toEqual({
        outcome: 'deprovisioned',
      });
      addCommunity(live, SUCCESSOR, freed);
      // Hazard: the restored community still holds the slug.
      expect(communitySlugs(db, DEPROVISIONED)).toEqual([
        { id: DEPROVISIONED, slug: freed },
      ]);

      const first = replayAccountChanges(live, db, auditMarker);
      expect(first.lineage).toBe('verified');
      expect(first.communitiesUpdated).toEqual([DEPROVISIONED]);
      expect(communitySlugs(db, DEPROVISIONED)).toEqual(
        communitySlugs(live, DEPROVISIONED)
      );

      // Operator step: re-create the community created since from the frozen
      // database.
      recreate(db, 'communities', SUCCESSOR);
      expect(communitySlugs(db, DEPROVISIONED, SUCCESSOR)).toEqual(
        communitySlugs(live, DEPROVISIONED, SUCCESSOR)
      );
      // Rerun: nothing left to change.
      const before = snapshotSqlite(db);
      const rerun = replayAccountChanges(live, db, auditMarker);
      expect(rerun.lineage).toBe('verified');
      expect(rerun.communitiesUpdated).toEqual([]);
      expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      removeDeprovisionFixtures(DEPROVISIONED, SUCCESSOR);
    }
  });

  it('copies tombstone slugs in two passes when a restored community still holds the slug another deprovisioned community receives', async () => {
    const { db } = restore('lineage-slug-chain', true);
    const SECOND = 788; // deprovisioned second, onto the slug the first freed
    const FIRST = 789; // held SECOND's tombstone slug at backup time
    for (const target of [live, db]) {
      addCommunity(target, SECOND);
      addCommunity(target, FIRST, `deprovisioned-${SECOND}`);
      addSuperAdmin(target);
    }
    try {
      expect(await deprovision(FIRST)).toEqual({ outcome: 'deprovisioned' });
      expect(await deprovision(SECOND)).toEqual({
        outcome: 'deprovisioned',
      });
      // The writer takes the first free candidate.
      expect(communitySlugs(live, SECOND, FIRST)).toEqual([
        { id: SECOND, slug: `deprovisioned-${SECOND}` },
        { id: FIRST, slug: `deprovisioned-${FIRST}` },
      ]);

      const result = replayAccountChanges(live, db, auditMarker);
      expect(result.lineage).toBe('verified');
      expect(result.communitiesUpdated).toEqual([SECOND, FIRST]);
      expect(communitySlugs(db, SECOND, FIRST)).toEqual(
        communitySlugs(live, SECOND, FIRST)
      );
      // No temporary slug is left behind, and a rerun changes nothing.
      expect(
        db
          .prepare(
            "SELECT count(*) AS n FROM communities WHERE slug LIKE 'restore-slug %'"
          )
          .get()
      ).toEqual({ n: 0 });
      const before = snapshotSqlite(db);
      const rerun = replayAccountChanges(live, db, auditMarker);
      expect(rerun.lineage).toBe('verified');
      expect(rerun.communitiesUpdated).toEqual([]);
      expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
    } finally {
      removeDeprovisionFixtures(SECOND, FIRST);
    }
  });

  it('refuses a tombstone slug that a restored community keeps, changing nothing', async () => {
    const { db } = restore('lineage-slug-held', true);
    const TOMBSTONED = 790;
    const KEEPER = 791; // holds TOMBSTONED's tombstone slug in the restored copy
    for (const target of [live, db]) {
      addCommunity(target, TOMBSTONED);
      addCommunity(target, KEEPER, `deprovisioned-${TOMBSTONED}`);
      addSuperAdmin(target);
    }
    try {
      // Nothing the application writes: the frozen database moved the holder
      // to another slug, so only the override replays past the lineage check.
      live
        .prepare('UPDATE communities SET slug = ? WHERE id = ?')
        .run('moved', KEEPER);
      expect(await deprovision(TOMBSTONED)).toEqual({
        outcome: 'deprovisioned',
      });
      const before = snapshotSqlite(db);
      expect(() =>
        replayAccountChanges(live, db, auditMarker, OVERRIDE)
      ).toThrow(
        new RegExp(
          `tombstone slug deprovisioned-${TOMBSTONED} .*community ${KEEPER}.*no rows were changed`
        )
      );
      expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
    } finally {
      removeDeprovisionFixtures(TOMBSTONED, KEEPER);
    }
  });

  // SQLite ids are 64-bit integers. As numbers, 2^53 and 2^53 + 1 are one
  // value: every id the replay looks a row up by, compares or binds is kept
  // exact, and only what it reports narrows back to a number, when that is
  // still exact.
  const INT64_A = 9007199254740992n; // 2^53
  const INT64_B = 9007199254740993n; // 2^53 + 1: Number(INT64_B) === Number(INT64_A)
  /** An account of alpha without an email, active, with no username. */
  const addUser = (
    target: Sqlite.Database,
    id: bigint,
    firstName: string,
    createdAt: number,
    role = 'viewer'
  ) =>
    target
      .prepare(
        "INSERT INTO users (id, first_name, last_name, role, community_id, is_active, password_hash, created_at, updated_at) VALUES (?, ?, 'Int64', ?, ?, 1, 'x', ?, ?)"
      )
      .run(id, firstName, role, ids.alpha, createdAt, createdAt);
  /**
   * A row inserted with an explicit id moves AUTOINCREMENT past it, and the
   * frozen database is shared by every test: puts each table's sequence back
   * once the test is done, so later rows take the ids they always did.
   */
  const sequenceRestorer = (...tables: string[]) => {
    const saved = tables.map((table) => {
      const row = live
        .prepare('SELECT seq FROM sqlite_sequence WHERE name = ?')
        .get(table) as { seq: number } | undefined;
      return [table, row?.seq] as const;
    });
    return () => {
      for (const [table, seq] of saved) {
        if (seq === undefined)
          live.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(table);
        else
          live
            .prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?')
            .run(seq, table);
      }
    };
  };

  it('keeps community ids one integer apart beyond 2^53 apart: a withdrawal is not skipped because its neighbour already holds the frozen flags', () => {
    const { db } = restore('int64-communities', true);
    const flags =
      'SELECT id, is_active, public_stories, beta FROM communities WHERE id IN (?, ?) ORDER BY id';
    // At backup time A is active, and B was withdrawn before the backup: the
    // restored copy already holds exactly the flags A is withdrawn with after.
    const restoreSequences = sequenceRestorer('communities');
    for (const target of [live, db]) {
      addCommunity(target, INT64_A, 'int64-a');
      addCommunity(target, INT64_B, 'int64-b');
      target
        .prepare('UPDATE communities SET is_active = 0, beta = 1 WHERE id = ?')
        .run(INT64_B);
    }
    // After the backup: A is withdrawn too.
    live
      .prepare('UPDATE communities SET is_active = 0, beta = 1 WHERE id = ?')
      .run(INT64_A);
    try {
      const result = replayAccountChanges(live, db, auditMarker);
      expect(result.lineage).toBe('verified');
      expect(db.prepare(flags).all(INT64_A, INT64_B)).toEqual(
        live.prepare(flags).all(INT64_A, INT64_B)
      );
      // Only A changed, and it is reported as itself.
      expect(result.communitiesUpdated).toEqual([INT64_A]);
    } finally {
      live
        .prepare('DELETE FROM communities WHERE id IN (?, ?)')
        .run(INT64_A, INT64_B);
      restoreSequences();
    }
  });

  it('keeps user ids one integer apart beyond 2^53 apart: an account is replayed onto its own row, and a post-backup account is reported missing instead of written over its neighbour', () => {
    const { db } = restore('int64-users', true);
    const C = INT64_A + 4n; // Number(D), the id below it, rounds to Number(C)
    const D = INT64_A + 3n; // created after the backup
    const createdAt = Date.now();
    // U and V are in both databases and differ, as the replay compares them,
    // only in is_active once U is disabled after the backup: V was disabled
    // before it. C is in both; D only in the frozen one.
    const restoreSequences = sequenceRestorer('users');
    for (const target of [live, db]) {
      addUser(target, INT64_A, 'U', createdAt);
      addUser(target, INT64_B, 'V', createdAt);
      addUser(target, C, 'C', createdAt);
      target
        .prepare('UPDATE users SET is_active = 0 WHERE id = ?')
        .run(INT64_B);
    }
    live.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(INT64_A);
    addUser(live, D, 'D', createdAt, 'admin');
    // A post-backup account with an id that is a safe integer.
    const SAFE = 2000;
    addUser(live, BigInt(SAFE), 'Safe', createdAt);
    try {
      const result = replayAccountChanges(live, db, auditMarker);
      const user = (id: bigint) =>
        db
          .prepare('SELECT is_active, role, first_name FROM users WHERE id = ?')
          .get(id);
      // Disabled after the backup: disabled again, on its own row.
      expect(user(INT64_A)).toEqual({
        is_active: 0,
        role: 'viewer',
        first_name: 'U',
      });
      expect(user(INT64_B)).toEqual({
        is_active: 0,
        role: 'viewer',
        first_name: 'V',
      });
      // An account created after the backup has no restored row to receive it:
      // the account whose id is Number(D) keeps its own row.
      expect(user(C)).toEqual({
        is_active: 1,
        role: 'viewer',
        first_name: 'C',
      });
      expect(
        db.prepare('SELECT count(*) AS n FROM users WHERE id = ?').get(D)
      ).toEqual({ n: 0 });
      expect(result.replayed).toContain(INT64_A);
      expect(result.replayed).not.toContain(INT64_B);
      // Both are reported: the large id exactly, as it is stored, and never as
      // the number it rounds to; the safe one as a number.
      expect(result.missing).toContain(D);
      expect(result.missing).not.toContain(Number(D));
      expect(result.missing).toContain(SAFE);
    } finally {
      live
        .prepare('DELETE FROM users WHERE id IN (?, ?, ?, ?, ?)')
        .run(INT64_A, INT64_B, C, D, SAFE);
      restoreSequences();
    }
  });

  it('skips the claim evidence and authority rows of a community and an account created after the backup with ids beyond 2^53, instead of moving them to the ids they round to', () => {
    const { db } = restore('int64-authority', true);
    // In the backup: community A, unclaimed, and the account UA. After it:
    // community B, its claimant VB, and what VB's claim and request recorded.
    const createdAt = Date.now();
    const now = Date.now();
    const restoreSequences = sequenceRestorer('communities', 'users');
    for (const target of [live, db]) {
      addCommunity(target, INT64_A, 'int64-a');
      addUser(target, INT64_A, 'UA', createdAt);
    }
    addCommunity(live, INT64_B, 'int64-b');
    addUser(live, INT64_B, 'VB', createdAt);
    live
      .prepare(
        "INSERT INTO claim_tokens (community_id, token_hash, issued_by, created_at, expires_at, consumed_at, consumed_by) VALUES (?, 'int64-claim-hash', ?, ?, ?, ?, ?)"
      )
      .run(INT64_B, ids.adminAlpha, now - 2000, now + 3600_000, now, INT64_B);
    live
      .prepare(
        "INSERT INTO audit_entries (community_id, actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, ?, 'claim_token.consume', 'claim_token', '[]', 'success', ?)"
      )
      .run(INT64_B, INT64_B, now);
    live
      .prepare(
        "INSERT INTO community_sovereignty_requests (id, community_id, kind, state, initiated_by, initiated_by_role, requested_at, updated_at) VALUES ('req-int64', ?, 'erasure', 'requested', ?, 'admin', ?, ?)"
      )
      .run(INT64_B, INT64_B, now, now);
    // A steward designation of the account created after the backup.
    live
      .prepare(
        'INSERT INTO community_stewards (community_id, user_id, designated_by, designated_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(INT64_A, INT64_B, ids.adminAlpha, now, now);
    try {
      const result = replayAccountChanges(live, db, auditMarker);
      expect(result.lineage).toBe('verified');
      // Nothing of B or VB reached A or UA, the rows Number(B) and
      // Number(VB) name: A holds no claim, no request and no steward.
      const count = (table: string, column: string, id: bigint) =>
        db
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`)
          .get(id);
      expect(count('claim_tokens', 'community_id', INT64_A)).toEqual({ n: 0 });
      expect(count('audit_entries', 'community_id', INT64_A)).toEqual({
        n: 0,
      });
      expect(
        count('community_sovereignty_requests', 'community_id', INT64_A)
      ).toEqual({ n: 0 });
      expect(count('community_stewards', 'user_id', INT64_A)).toEqual({ n: 0 });
      expect(result.reconciled.claim_tokens.skipped).toBe(1);
      expect(result.reconciled.claim_audit.skipped).toBe(1);
      expect(result.reconciled.community_sovereignty_requests.skipped).toBe(1);
      expect(result.reconciled.community_stewards).toEqual({
        copied: 0,
        skipped: 1,
        actorsNulled: 0,
      });
      // A is still unclaimed, so its first administrator can claim it.
      expect(claimable(db, Number(INT64_A))).toBe(1);
    } finally {
      live
        .prepare(
          "DELETE FROM community_sovereignty_requests WHERE id = 'req-int64'"
        )
        .run();
      live
        .prepare('DELETE FROM community_stewards WHERE user_id = ?')
        .run(INT64_B);
      live
        .prepare('DELETE FROM claim_tokens WHERE community_id = ?')
        .run(INT64_B);
      live
        .prepare('DELETE FROM audit_entries WHERE community_id = ?')
        .run(INT64_B);
      live
        .prepare('DELETE FROM users WHERE id IN (?, ?)')
        .run(INT64_A, INT64_B);
      live
        .prepare('DELETE FROM communities WHERE id IN (?, ?)')
        .run(INT64_A, INT64_B);
      restoreSequences();
    }
  });

  it('takes the audit id to replay after as a BigInt, and refuses a number that may stand for two ids', () => {
    const { db } = restore('int64-after-id', true);
    const refused =
      /replay after must be a non-negative integer.*no account rows were changed/;
    const before = snapshotSqlite(db);
    expect(() => replayAccountChanges(live, db, 2 ** 53)).toThrow(refused);
    // Nor one no SQLite integer can hold.
    expect(() =>
      replayAccountChanges(live, db, BigInt(auditMarker) + 2n ** 63n)
    ).toThrow(refused);
    expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
    expect(replayAccountChanges(live, db, BigInt(auditMarker)).lineage).toBe(
      'verified'
    );
  });

  it('refuses, before any write, an audit entry naming a resource id beyond 2^53, which its JSON text cannot hand back exactly', () => {
    const { db } = restore('int64-audit-entry', true);
    // Not something the application can write (validateResourceIds admits a
    // resource id only as a safe integer): as a number the id is 2^53.
    const entryId = Number(
      live
        .prepare(
          "INSERT INTO audit_entries (actor_id, action, resource_type, resource_ids, outcome, created_at) VALUES (?, 'user.update', 'user', '[9007199254740993]', 'success', ?)"
        )
        .run(ids.adminAlpha, Date.now()).lastInsertRowid
    );
    try {
      const before = snapshotSqlite(db);
      expect(() => replayAccountChanges(live, db, auditMarker)).toThrow(
        new RegExp(
          `audit entry ${entryId} .*not a safe integer.*no account rows were changed`
        )
      );
      expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
    } finally {
      live.prepare('DELETE FROM audit_entries WHERE id = ?').run(entryId);
    }
  });

  // A refusal names the override only for a backup the check cannot anchor.
  const OVERRIDE_FLAG = '--allow-unrelated-lineage';
  const MISMATCH = /lineage\/audit mismatch: it must not be bypassed/;
  /** The message of the refusal a run without the override throws. */
  const refusalOf = (db: Sqlite.Database) => {
    try {
      replayAccountChanges(live, db, auditMarker);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error('expected the replay to be refused');
  };

  it('names --allow-unrelated-lineage for a backup with no audit entries, and for one whose only audit entries are claim copies', () => {
    const empty = restore('override-hint-empty', true).db;
    empty.prepare('DELETE FROM audit_entries').run();
    const forEmpty = refusalOf(empty);
    expect(forEmpty).toContain('restored database has no audit entries');
    expect(forEmpty).toContain('No account rows were changed');
    expect(forEmpty).toContain(OVERRIDE_FLAG);
    expect(forEmpty).not.toMatch(MISMATCH);

    const { db } = claimedCopy('override-hint-claims', 'late');
    try {
      db.prepare('DELETE FROM audit_entries').run();
      replayAccountChanges(live, db, auditMarker, OVERRIDE);
      const forClaims = refusalOf(db);
      expect(forClaims).toContain(
        'no audit entries besides successful claim entries'
      );
      expect(forClaims).toContain('No account rows were changed');
      expect(forClaims).toContain(OVERRIDE_FLAG);
      expect(forClaims).not.toMatch(MISMATCH);
    } finally {
      removeClaim(CLAIMED);
    }
  });

  it.each([
    [
      'an altered newest audit entry',
      'audit',
      (db: Sqlite.Database) =>
        db
          .prepare(
            "UPDATE audit_entries SET outcome = 'failure' WHERE id = (SELECT max(id) FROM audit_entries)"
          )
          .run(),
      /newest restored audit entry .* is absent or different/,
    ],
    [
      'a restored community the frozen database holds differently',
      'community',
      (db: Sqlite.Database) =>
        db
          .prepare('UPDATE communities SET slug = ? WHERE id = ?')
          .run('renamed', ids.alpha),
      /community .* differs in the frozen database/,
    ],
    [
      'a newest user the frozen database holds differently',
      'user',
      (db: Sqlite.Database) =>
        db
          .prepare(
            'UPDATE users SET created_at = created_at + 1 WHERE id = (SELECT id FROM users ORDER BY created_at DESC, id DESC LIMIT 1)'
          )
          .run(),
      /newest restored user .* differs in the frozen database/,
    ],
  ] as const)(
    'names no override for a lineage/audit mismatch: %s',
    (_mismatch, dir, alter, reason) => {
      const db = restore(`override-hint-mismatch-${dir}`, true).db;
      alter(db);
      const before = snapshotSqlite(db);
      const message = refusalOf(db);
      expect(message).toMatch(reason);
      expect(message).toContain('No account rows were changed');
      expect(message).toMatch(MISMATCH);
      expect(message).not.toContain(OVERRIDE_FLAG);
      expect(diffSnapshots(before, snapshotSqlite(db))).toEqual([]);
    }
  );

  it('names no override when a mismatch sits beside a reason the override covers', () => {
    const { db, claim } = claimedCopy('override-hint-both', 'late');
    try {
      db.prepare('DELETE FROM audit_entries').run();
      replayAccountChanges(live, db, auditMarker, OVERRIDE);
      // The only restored entry is now a claim copy, and it is altered.
      db.prepare(
        "UPDATE audit_entries SET resource_ids = '[1]' WHERE id = ?"
      ).run(claim.auditId);
      const message = refusalOf(db);
      expect(message).toContain(
        'no audit entries besides successful claim entries'
      );
      expect(message).toContain(
        'is absent or different in the frozen database'
      );
      expect(message).toMatch(MISMATCH);
      expect(message).not.toContain(OVERRIDE_FLAG);
    } finally {
      removeClaim(CLAIMED);
    }
  });
});
