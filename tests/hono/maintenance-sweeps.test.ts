/**
 * Focused tests for the scheduled maintenance sweeps (§6.7 §6.8): the hourly
 * Workers cron and the Node unref'd interval run the 90-day audit IP/UA
 * scrub, the expired-session delete and the spent non-blocking throttle-row
 * delete. Each job is one row-capped statement in its own try/catch: one
 * failing job must not block the others, and the rows beyond the cap wait
 * for the next tick.
 *
 * The same runs reclaim unreferenced staged files (#326): a `files` row that
 * no relation references is removed with its bytes once it is older than the
 * retention window, and never while the orphan sweep's restore hold is set.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import {
  MAINTENANCE_SWEEP_FIRST_DELAY_MS,
  MAINTENANCE_SWEEP_INTERVAL_MS,
  UNREFERENCED_FILE_RETENTION_MS,
  UNREFERENCED_FILE_SWEEP_LIMIT,
  WORKER_PAID_UNREFERENCED_FILE_SWEEP_LIMIT,
  WORKER_UNREFERENCED_FILE_SWEEP_LIMIT,
  runMaintenanceSweeps,
  scheduleMaintenanceSweeps,
  workerUnreferencedFileSweepLimit,
} from '../../src/services/maintenance-sweeps.js';
import { HonoAuthRepository } from '../../src/repositories/hono-auth.repository.js';
import { scrubExpiredAuditNetworkMetadata } from '../../src/repositories/audit-entry.repository.js';
import { tablesFor } from '../../src/db/dialect.js';
import {
  ORPHAN_SWEEP_HOLD_KEY,
  type FoundationStorage,
} from '../../src/services/hono-foundation.service.js';
import { AUTH_THROTTLE_WINDOW_MS } from '../../src/shared/auth-policy.js';
import { MAINTENANCE_SWEEP_ROW_LIMIT } from '../../src/shared/maintenance-sweep.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('scheduleMaintenanceSweeps', () => {
  it('names first-delay and interval constants on the hourly cadence', () => {
    expect(MAINTENANCE_SWEEP_FIRST_DELAY_MS).toBe(30 * 60 * 1000);
    // Offset from the interval so the first run never coincides with a tick.
    expect(MAINTENANCE_SWEEP_FIRST_DELAY_MS).toBeLessThan(
      MAINTENANCE_SWEEP_INTERVAL_MS
    );
    expect(MAINTENANCE_SWEEP_INTERVAL_MS).toBe(60 * 60 * 1000);
  });

  it('schedules the first run once after the named delay and the interval on repeat, unref’d', () => {
    const calls: Array<{ ms: number; repeat: boolean }> = [];
    const firstTimer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    const intervalTimer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    const fakeSetTimeout = (cb: () => void, ms: number) => {
      void cb;
      calls.push({ ms, repeat: false });
      return firstTimer;
    };
    const fakeSetInterval = (cb: () => void, ms: number) => {
      void cb;
      calls.push({ ms, repeat: true });
      return intervalTimer;
    };

    const run = vi.fn();
    const scheduled = scheduleMaintenanceSweeps(run, {
      setTimeoutFn: fakeSetTimeout,
      setIntervalFn: fakeSetInterval,
    });

    // No sweep runs eagerly at scheduling time (i.e. not at startup).
    expect(run).not.toHaveBeenCalled();
    expect(calls).toEqual([
      { ms: MAINTENANCE_SWEEP_FIRST_DELAY_MS, repeat: false },
      { ms: MAINTENANCE_SWEEP_INTERVAL_MS, repeat: true },
    ]);
    expect(scheduled.first).toBe(firstTimer);
    expect(scheduled.interval).toBe(intervalTimer);
    for (const timer of [firstTimer, intervalTimer]) {
      expect(timer.unref).toHaveBeenCalledTimes(1);
    }
  });
});

describe('runMaintenanceSweeps', () => {
  const openDbs: Sqlite.Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
  });

  function seed(): { sqlite: Sqlite.Database; nowMs: number } {
    const sqlite = new Sqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    openDbs.push(sqlite);
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: 'src/db/migrations' });
    const nowMs = Date.now();
    sqlite
      .prepare(
        "INSERT INTO communities(id,name,slug,created_at,updated_at) VALUES(1,'Sweep Nation','sweep-nation',?,?)"
      )
      .run(nowMs, nowMs);
    sqlite
      .prepare(
        "INSERT INTO users(id,email,password_hash,first_name,last_name,role,community_id,created_at,updated_at) VALUES(1,'sweep@example.test','anchor-hash','Sweep','User','member',1,?,?)"
      )
      .run(nowMs, nowMs);
    return { sqlite, nowMs };
  }

  function seedAuditRow(
    sqlite: Sqlite.Database,
    action: string,
    createdAtMs: number
  ) {
    sqlite
      .prepare(
        `INSERT INTO audit_entries(community_id,actor_id,action,resource_type,resource_ids,outcome,ip_address,user_agent,created_at)
         VALUES(1,1,?,?, '[]','success',?,?,?)`
      )
      .run(action, 'auth', '203.0.113.9', 'sweep-agent/1.0', createdAtMs);
  }

  function seedSession(
    sqlite: Sqlite.Database,
    id: string,
    idleExpiresAtMs: number,
    absoluteExpiresAtMs: number | null
  ) {
    sqlite
      .prepare(
        `INSERT INTO sessions(id,token_hash,user_id,expires_at,kind,created_at,last_seen_at,idle_expires_at,absolute_expires_at)
         VALUES(?,?,1,?,'standard',?,?,?,?)`
      )
      .run(
        id,
        `hash-${id}`,
        idleExpiresAtMs,
        idleExpiresAtMs - 1000,
        idleExpiresAtMs - 1000,
        idleExpiresAtMs,
        absoluteExpiresAtMs
      );
  }

  function seedThrottle(
    sqlite: Sqlite.Database,
    key: string,
    windowStartedAtMs: number,
    blockedUntilMs: number | null
  ) {
    sqlite
      .prepare(
        "INSERT INTO auth_throttle(key,kind,community_id,failures,window_started_at,blocked_until) VALUES(?,'ip',NULL,3,?,?)"
      )
      .run(key, windowStartedAtMs, blockedUntilMs);
  }

  it('scrubs the past-90-day audit row, removes the expired session and the spent throttle row, keeps live rows', async () => {
    const { sqlite, nowMs } = seed();
    seedAuditRow(sqlite, 'auth.login', nowMs - 100 * DAY_MS);
    seedAuditRow(sqlite, 'auth.logout', nowMs - 10 * DAY_MS);
    seedSession(sqlite, 'sess-idle-expired', nowMs - 1000, nowMs + 30 * DAY_MS);
    seedSession(
      sqlite,
      'sess-absolute-expired',
      nowMs + 5 * DAY_MS,
      nowMs - 1000
    );
    seedSession(sqlite, 'sess-live', nowMs + 5 * DAY_MS, nowMs + 30 * DAY_MS);
    seedThrottle(
      sqlite,
      'throttle-spent',
      nowMs - 2 * AUTH_THROTTLE_WINDOW_MS,
      null
    );
    seedThrottle(
      sqlite,
      'throttle-blocked',
      nowMs - 2 * AUTH_THROTTLE_WINDOW_MS,
      nowMs + 3600_000
    );

    const log = vi.fn();
    const db = drizzle(sqlite);
    await runMaintenanceSweeps(db, { now: () => new Date(nowMs), log });
    expect(log).not.toHaveBeenCalled();

    const audits = sqlite
      .prepare(
        'SELECT action, ip_address, user_agent FROM audit_entries ORDER BY id'
      )
      .all() as Array<{
      action: string;
      ip_address: string | null;
      user_agent: string | null;
    }>;
    expect(audits).toHaveLength(2);
    expect(audits[0]).toEqual({
      action: 'auth.login',
      ip_address: null,
      user_agent: null,
    });
    expect(audits[1]).toEqual({
      action: 'auth.logout',
      ip_address: '203.0.113.9',
      user_agent: 'sweep-agent/1.0',
    });

    const sessionIds = (
      sqlite.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>
    ).map((row) => row.id);
    expect(sessionIds).toEqual(['sess-live']);

    const throttleKeys = (
      sqlite.prepare('SELECT key FROM auth_throttle').all() as Array<{
        key: string;
      }>
    ).map((row) => row.key);
    expect(throttleKeys).toEqual(['throttle-blocked']);
  });

  it('keeps a just-lapsed escalated block so the sweep never resets the backoff ladder', async () => {
    const { sqlite, nowMs } = seed();
    // Escalated for longer than one window: window_started_at is old, but the
    // block only lapsed a minute ago. The increment path still treats it as
    // live (quiet window not yet elapsed past the block), so the sweep must too.
    seedThrottle(
      sqlite,
      'throttle-escalated',
      nowMs - 3 * AUTH_THROTTLE_WINDOW_MS,
      nowMs - 60_000
    );
    // Quiet for a full window past its block: spent.
    seedThrottle(
      sqlite,
      'throttle-quiet',
      nowMs - 5 * AUTH_THROTTLE_WINDOW_MS,
      nowMs - AUTH_THROTTLE_WINDOW_MS - 60_000
    );
    const auth = new HonoAuthRepository(drizzle(sqlite));
    expect(await auth.sweepAuthThrottle(nowMs)).toBe(1);
    const keys = (
      sqlite.prepare('SELECT key FROM auth_throttle').all() as Array<{
        key: string;
      }>
    ).map((row) => row.key);
    expect(keys).toEqual(['throttle-escalated']);
  });

  it('caps each statement at the row limit; rows beyond the cap wait for the next tick', async () => {
    const { sqlite, nowMs } = seed();
    seedAuditRow(sqlite, 'auth.login', nowMs - 100 * DAY_MS);
    seedAuditRow(sqlite, 'auth.revoke', nowMs - 100 * DAY_MS);
    seedSession(sqlite, 'sess-1', nowMs - 1000, null);
    seedSession(sqlite, 'sess-2', nowMs - 1000, null);
    seedThrottle(
      sqlite,
      'throttle-1',
      nowMs - 2 * AUTH_THROTTLE_WINDOW_MS,
      null
    );
    seedThrottle(
      sqlite,
      'throttle-2',
      nowMs - 2 * AUTH_THROTTLE_WINDOW_MS,
      null
    );

    const db = drizzle(sqlite);
    const scrub = await scrubExpiredAuditNetworkMetadata(db, {
      now: new Date(nowMs),
      limit: 1,
    });
    expect(scrub.scrubbedCount).toBe(1);
    const auth = new HonoAuthRepository(db);
    expect(await auth.sweepExpiredSessions(nowMs, 1)).toBe(1);
    expect(await auth.sweepAuthThrottle(nowMs, 1)).toBe(1);

    const remainingAudit = sqlite
      .prepare(
        'SELECT COUNT(*) AS n FROM audit_entries WHERE ip_address IS NOT NULL'
      )
      .get() as { n: number };
    expect(remainingAudit.n).toBe(1);
    expect(
      (
        sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get() as {
          n: number;
        }
      ).n
    ).toBe(1);
    expect(
      (
        sqlite.prepare('SELECT COUNT(*) AS n FROM auth_throttle').get() as {
          n: number;
        }
      ).n
    ).toBe(1);
  });

  it('isolates a failing job: one broken sweep does not block the other two', async () => {
    const { sqlite, nowMs } = seed();
    seedAuditRow(sqlite, 'auth.login', nowMs - 100 * DAY_MS);
    seedThrottle(
      sqlite,
      'throttle-spent',
      nowMs - 2 * AUTH_THROTTLE_WINDOW_MS,
      null
    );
    // Break only the sessions sweep.
    sqlite.exec('DROP TABLE sessions');

    const log = vi.fn();
    const db = drizzle(sqlite);
    await expect(
      runMaintenanceSweeps(db, { now: () => new Date(nowMs), log })
    ).resolves.toBeUndefined();

    expect(log).toHaveBeenCalledWith('maintenance: session sweep failed');
    expect(log).toHaveBeenCalledTimes(1);

    const audit = sqlite
      .prepare('SELECT ip_address, user_agent FROM audit_entries')
      .get() as { ip_address: string | null; user_agent: string | null };
    expect(audit.ip_address).toBeNull();
    expect(audit.user_agent).toBeNull();
    const throttle = sqlite
      .prepare('SELECT key FROM auth_throttle')
      .all() as Array<{ key: string }>;
    expect(throttle).toHaveLength(0);
  });

  describe('unreferenced-file sweep (#326)', () => {
    /** In-memory bytes; system objects (the hold marker) share the map. */
    function createByteStorage(): {
      objects: Map<string, Uint8Array>;
      storage: FoundationStorage;
    } {
      const objects = new Map<string, Uint8Array>();
      const storage: FoundationStorage = {
        read: async (key) => {
          const body = objects.get(key);
          return body ? { size: body.byteLength, body } : null;
        },
        delete: async (key) => {
          objects.delete(key);
        },
        getSystemObject: async (key) => objects.get(key) ?? null,
      };
      return { objects, storage };
    }

    /** Seed one community file row and return its storage key. */
    function seedFile(
      sqlite: Sqlite.Database,
      file: { id: string; createdAtMs: number; communityId?: number }
    ): string {
      const communityId = file.communityId ?? 1;
      const key = `communities/${communityId}/media/${file.id}`;
      sqlite
        .prepare(
          `INSERT INTO files(id,filename,original_name,path,storage_key,url,mime_type,size,byte_size,community_id,uploaded_by,is_active,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'image/png',3,3,?,1,1,?,?)`
        )
        .run(
          file.id,
          file.id,
          `${file.id}.png`,
          key,
          key,
          `/v2/media/${file.id}`,
          communityId,
          file.createdAtMs,
          file.createdAtMs
        );
      return key;
    }

    function fileIds(sqlite: Sqlite.Database): string[] {
      return (
        sqlite.prepare('SELECT id FROM files ORDER BY id').all() as Array<{
          id: string;
        }>
      ).map((row) => row.id);
    }

    /** A stale unattached upload, a stale attached one and a too-new one. */
    function seedRetentionFixture(sqlite: Sqlite.Database, nowMs: number) {
      const pastMs = nowMs - UNREFERENCED_FILE_RETENTION_MS - 60_000;
      const withinMs = nowMs - UNREFERENCED_FILE_RETENTION_MS + 60_000;
      const keys = {
        stale: seedFile(sqlite, { id: 'stale-staged', createdAtMs: pastMs }),
        attached: seedFile(sqlite, { id: 'attached', createdAtMs: pastMs }),
        fresh: seedFile(sqlite, { id: 'fresh-staged', createdAtMs: withinMs }),
      };
      sqlite
        .prepare(
          `INSERT INTO attachments(community_id,file_id,owner_type,owner_id,role,ordinal,created_at)
           VALUES(1,'attached','story',7,'story_media',0,?)`
        )
        .run(pastMs);
      const { objects, storage } = createByteStorage();
      for (const key of Object.values(keys)) {
        objects.set(key, Uint8Array.from([1, 2, 3]));
      }
      return { objects, storage, keys };
    }

    it('names a retention window longer than the sweep interval, and plan-switched Workers limits below the Node row cap', () => {
      expect(UNREFERENCED_FILE_RETENTION_MS).toBe(24 * 60 * 60 * 1000);
      // Shorter than the interval, a file could age past the window between
      // two runs without any run ever seeing it inside it.
      expect(UNREFERENCED_FILE_RETENTION_MS).toBeGreaterThan(
        MAINTENANCE_SWEEP_INTERVAL_MS
      );
      // Node: the row cap every other maintenance job runs under.
      expect(UNREFERENCED_FILE_SWEEP_LIMIT).toBe(MAINTENANCE_SWEEP_ROW_LIMIT);
      // Workers: one D1 and one R2 operation per swept file, so far fewer.
      expect(WORKER_UNREFERENCED_FILE_SWEEP_LIMIT).toBe(2);
      expect(WORKER_PAID_UNREFERENCED_FILE_SWEEP_LIMIT).toBe(50);
      expect(workerUnreferencedFileSweepLimit()).toBe(
        WORKER_UNREFERENCED_FILE_SWEEP_LIMIT
      );
      expect(workerUnreferencedFileSweepLimit('free')).toBe(
        WORKER_UNREFERENCED_FILE_SWEEP_LIMIT
      );
      expect(workerUnreferencedFileSweepLimit('paid')).toBe(
        WORKER_PAID_UNREFERENCED_FILE_SWEEP_LIMIT
      );
      for (const plan of ['free', 'paid'] as const) {
        expect(workerUnreferencedFileSweepLimit(plan)).toBeLessThan(
          UNREFERENCED_FILE_SWEEP_LIMIT
        );
      }
    });

    it('reclaims an unreferenced staged file past the retention window and keeps a referenced file and a too-new one', async () => {
      const { sqlite, nowMs } = seed();
      const { objects, storage, keys } = seedRetentionFixture(sqlite, nowMs);

      const log = vi.fn();
      await runMaintenanceSweeps(drizzle(sqlite), {
        now: () => new Date(nowMs),
        log,
        storage,
      });
      expect(log).not.toHaveBeenCalled();

      // Row and bytes are gone for the never-attached upload.
      expect(fileIds(sqlite)).toEqual(['attached', 'fresh-staged']);
      expect([...objects.keys()].sort()).toEqual(
        [keys.attached, keys.fresh].sort()
      );
    });

    it('keeps a file that any relation references: attachment, branding, static map, import source CSV or preview-held staged media', async () => {
      const { sqlite, nowMs } = seed();
      const pastMs = nowMs - UNREFERENCED_FILE_RETENTION_MS - 60_000;
      // A map config is one per community, so the static map lives in a
      // second community.
      sqlite
        .prepare(
          `INSERT INTO communities(id,name,slug,created_at,updated_at) VALUES(2,'Sweep Map Nation','sweep-map-nation',?,?)`
        )
        .run(pastMs, pastMs);
      const keys = {
        attached: seedFile(sqlite, { id: 'attached', createdAtMs: pastMs }),
        branding: seedFile(sqlite, { id: 'branding', createdAtMs: pastMs }),
        staticMap: seedFile(sqlite, {
          id: 'static-map',
          createdAtMs: pastMs,
          communityId: 2,
        }),
        sourceCsv: seedFile(sqlite, {
          id: 'source-csv',
          createdAtMs: pastMs,
        }),
        held: seedFile(sqlite, { id: 'held-staged', createdAtMs: pastMs }),
        // Positive control: nothing references this one.
        stale: seedFile(sqlite, { id: 'stale-staged', createdAtMs: pastMs }),
      };
      sqlite
        .prepare(
          `INSERT INTO attachments(community_id,file_id,owner_type,owner_id,role,ordinal,created_at)
           VALUES(1,'attached','place',7,'place_photo',0,?)`
        )
        .run(pastMs);
      sqlite
        .prepare(
          `INSERT INTO community_media(community_id,file_id,kind) VALUES(1,'branding','branding')`
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO community_map_configs(community_id,static_map_file_id,created_at,updated_at) VALUES(2,'static-map',?,?)`
        )
        .run(pastMs, pastMs);
      const db = drizzle(sqlite);
      await db.insert(tablesFor(db).importManifests).values({
        communityId: 1,
        kind: 'places',
        status: 'previewed',
        createdBy: null,
        sourceFileName: 'rows.csv',
        sourceFileId: 'source-csv',
        mappings: {},
        normalizedRows: { rows: [] },
        rowCount: 0,
        rowErrors: [],
        stagedFileIds: ['held-staged'],
        resultSummary: null,
        committedAt: null,
        createdAt: pastMs,
      });
      const { objects, storage } = createByteStorage();
      for (const key of Object.values(keys)) {
        objects.set(key, Uint8Array.from([4, 5, 6]));
      }

      const log = vi.fn();
      await runMaintenanceSweeps(db, {
        now: () => new Date(nowMs),
        log,
        storage,
      });
      expect(log).not.toHaveBeenCalled();

      expect(fileIds(sqlite)).toEqual([
        'attached',
        'branding',
        'held-staged',
        'source-csv',
        'static-map',
      ]);
      const { stale: _staleKey, ...keptKeys } = keys;
      expect([...objects.keys()].sort()).toEqual(
        Object.values(keptKeys).sort()
      );
    });

    it('bounds one run to the limit; unreferenced rows beyond it wait for the next tick', async () => {
      const { sqlite, nowMs } = seed();
      const pastMs = nowMs - UNREFERENCED_FILE_RETENTION_MS - 60_000;
      const keys = ['stale-a', 'stale-b', 'stale-c'].map((id) =>
        seedFile(sqlite, { id, createdAtMs: pastMs })
      );
      const { objects, storage } = createByteStorage();
      for (const key of keys) objects.set(key, Uint8Array.from([1]));
      const db = drizzle(sqlite);

      const run = () =>
        runMaintenanceSweeps(db, {
          now: () => new Date(nowMs),
          log: vi.fn(),
          storage,
          unreferencedFileSweepLimit: 1,
        });
      await run();
      expect(fileIds(sqlite)).toHaveLength(2);
      expect(objects.size).toBe(2);
      await run();
      expect(fileIds(sqlite)).toHaveLength(1);
      expect(objects.size).toBe(1);
      await run();
      expect(fileIds(sqlite)).toEqual([]);
      expect(objects.size).toBe(0);
    });

    it('does not run without a storage adapter: the rows and bytes stay untouched', async () => {
      const { sqlite, nowMs } = seed();
      const { objects, keys } = seedRetentionFixture(sqlite, nowMs);

      const log = vi.fn();
      await runMaintenanceSweeps(drizzle(sqlite), {
        now: () => new Date(nowMs),
        log,
      });
      expect(log).not.toHaveBeenCalled();
      expect(fileIds(sqlite)).toEqual([
        'attached',
        'fresh-staged',
        'stale-staged',
      ]);
      expect(objects.size).toBe(3);
      expect(objects.has(keys.stale)).toBe(true);
    });

    it('deletes nothing while ORPHAN_SWEEP_PAUSED holds the sweep; the row-only jobs still run', async () => {
      const { sqlite, nowMs } = seed();
      const { objects, storage, keys } = seedRetentionFixture(sqlite, nowMs);
      seedSession(sqlite, 'sess-idle-expired', nowMs - 1000, null);

      const log = vi.fn();
      await runMaintenanceSweeps(drizzle(sqlite), {
        now: () => new Date(nowMs),
        log,
        storage,
        sweepPaused: true,
      });

      // No row and no byte was removed...
      expect(fileIds(sqlite)).toEqual([
        'attached',
        'fresh-staged',
        'stale-staged',
      ]);
      expect(objects.has(keys.stale)).toBe(true);
      // ...and the hold is reported content-free.
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        'maintenance: unreferenced file sweep hold; sweep skipped'
      );
      // The byte-free sweeps are not paused by the restore hold.
      const sessionIds = (
        sqlite.prepare('SELECT id FROM sessions').all() as Array<{
          id: string;
        }>
      ).map((row) => row.id);
      expect(sessionIds).toEqual([]);
    });

    it('deletes nothing while the storage restore-hold marker exists, and resumes once it is lifted', async () => {
      const { sqlite, nowMs } = seed();
      const { objects, storage, keys } = seedRetentionFixture(sqlite, nowMs);
      // The marker lives outside the swept prefixes, in the same storage.
      objects.set(ORPHAN_SWEEP_HOLD_KEY, new TextEncoder().encode('hold\n'));
      const db = drizzle(sqlite);

      const held = vi.fn();
      await runMaintenanceSweeps(db, {
        now: () => new Date(nowMs),
        log: held,
        storage,
      });
      expect(fileIds(sqlite)).toEqual([
        'attached',
        'fresh-staged',
        'stale-staged',
      ]);
      expect(objects.has(keys.stale)).toBe(true);
      expect(held).toHaveBeenCalledTimes(1);
      expect(held).toHaveBeenCalledWith(
        'maintenance: unreferenced file sweep hold; sweep skipped'
      );

      // Lifting the hold re-enables the normal sweep; the marker itself is
      // never deleted by it.
      expect(objects.has(ORPHAN_SWEEP_HOLD_KEY)).toBe(true);
      objects.delete(ORPHAN_SWEEP_HOLD_KEY);
      const lifted = vi.fn();
      await runMaintenanceSweeps(db, {
        now: () => new Date(nowMs),
        log: lifted,
        storage,
      });
      expect(lifted).not.toHaveBeenCalled();
      expect(fileIds(sqlite)).toEqual(['attached', 'fresh-staged']);
      expect(objects.has(keys.stale)).toBe(false);
    });

    it('isolates a failing job: a failing unreferenced-file sweep is logged content-free and never blocks the others', async () => {
      const { sqlite, nowMs } = seed();
      const { storage } = seedRetentionFixture(sqlite, nowMs);
      seedAuditRow(sqlite, 'auth.login', nowMs - 100 * DAY_MS);
      // Break only the unreferenced-file sweep: its reference checks read
      // this table, the row-only sweeps never do.
      sqlite.exec('DROP TABLE community_media');

      const log = vi.fn();
      await expect(
        runMaintenanceSweeps(drizzle(sqlite), {
          now: () => new Date(nowMs),
          log,
          storage,
        })
      ).resolves.toBeUndefined();

      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        'maintenance: unreferenced file sweep failed'
      );
      // Content-free: no storage key, no file id, no error text.
      expect(JSON.stringify(log.mock.calls)).not.toMatch(
        /communities\/|stale-staged|no such table/i
      );
      // The audit scrub ran all the same.
      const audit = sqlite
        .prepare('SELECT ip_address, user_agent FROM audit_entries')
        .get() as { ip_address: string | null; user_agent: string | null };
      expect(audit.ip_address).toBeNull();
      expect(audit.user_agent).toBeNull();
    });
  });
});
