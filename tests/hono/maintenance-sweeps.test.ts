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
 * A row that no relation references may still be spoken for: an open import
 * preview can name it by UUID in its normalized rows, and another `files` row
 * can resolve to the same stored object. The sweep keeps the first, and keeps
 * the bytes of the second. Both hold on SQLite and on the D1 batch path.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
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
import {
  ImportsRepository,
  type CreatePreviewManifestInput,
} from '../../src/repositories/imports.repository.js';
import { tablesFor } from '../../src/db/dialect.js';
import {
  ORPHAN_SWEEP_HOLD_KEY,
  type FoundationStorage,
} from '../../src/services/hono-foundation.service.js';
import { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';
import { AUTH_THROTTLE_WINDOW_MS } from '../../src/shared/auth-policy.js';
import { MAINTENANCE_SWEEP_ROW_LIMIT } from '../../src/shared/maintenance-sweep.js';
import type { StoredNormalizedImportData } from '../../src/shared/schemas/imports.js';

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

    /**
     * Seed one community file row and return the stored object it resolves to
     * (`storage_key`, or `path` for a legacy row that has none).
     */
    function seedFile(
      sqlite: Sqlite.Database,
      file: {
        id: string;
        createdAtMs: number;
        communityId?: number;
        /** Legacy `path` column; defaults to the object key. */
        path?: string;
        /** `null` models a legacy row that resolves to its object through `path`. */
        storageKey?: string | null;
      }
    ): string {
      const communityId = file.communityId ?? 1;
      const key = `communities/${communityId}/media/${file.id}`;
      const path = file.path ?? key;
      const storageKey = file.storageKey === undefined ? key : file.storageKey;
      sqlite
        .prepare(
          `INSERT INTO files(id,filename,original_name,path,storage_key,url,mime_type,size,byte_size,community_id,uploaded_by,is_active,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'image/png',3,3,?,1,1,?,?)`
        )
        .run(
          file.id,
          file.id,
          `${file.id}.png`,
          path,
          storageKey,
          `/v2/media/${file.id}`,
          communityId,
          file.createdAtMs,
          file.createdAtMs
        );
      return storageKey ?? path;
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

    /**
     * One D1-shaped client over an in-memory SQLite database, driven through
     * the real drizzle-orm/d1 driver as tests/hono/media-attachments.test.ts
     * does. `batch()` runs its statements in one transaction, so the sweep
     * takes the D1 branch it takes on Workers.
     */
    function d1ClientOver(sqlite: Sqlite.Database) {
      return {
        prepare(query: string) {
          let params: unknown[] = [];
          const stmt = {
            bind(...values: unknown[]) {
              params = values;
              return stmt;
            },
            all: async () => ({
              results: sqlite.prepare(query).all(...params),
              success: true,
              meta: {},
            }),
            raw: async () =>
              sqlite
                .prepare(query)
                .raw(true)
                .all(...params),
            first: async () => sqlite.prepare(query).get(...params) ?? null,
            run: async () => {
              const info = sqlite.prepare(query).run(...params);
              return { success: true, meta: { changes: info.changes } };
            },
            _exec() {
              const prepared = sqlite.prepare(query);
              if (prepared.reader) return { results: prepared.all(...params) };
              const info = prepared.run(...params);
              return {
                results: [],
                success: true,
                meta: { changes: info.changes },
              };
            },
          };
          return stmt;
        },
        async batch(statements: Array<{ _exec: () => unknown }>) {
          return sqlite.transaction(() => statements.map((s) => s._exec()))();
        },
      };
    }

    /** One stored object that more than one `files` row can resolve to. */
    const SHARED_OBJECT = 'communities/1/media/shared-object';

    /** A drizzle instance for `sqlite` that takes the given backend's branch. */
    const connectAs = (backend: 'SQLite' | 'D1', sqlite: Sqlite.Database) =>
      backend === 'SQLite'
        ? drizzle(sqlite)
        : drizzleD1(
            d1ClientOver(sqlite) as unknown as Parameters<typeof drizzleD1>[0]
          );

    /**
     * What `POST /v2/imports/preview` stores when a CSV media cell names an
     * existing file the preview did not list in `mediaFileIds`: a `places`
     * row whose only attachment reference is `fileId`, `stagedByManifest:
     * false`. `staged_file_ids` never names it.
     */
    function rowsNaming(fileId: string): StoredNormalizedImportData {
      return {
        kind: 'places',
        rows: [
          {
            rowNumber: 1,
            name: 'Named Place',
            normalizedName: 'named place',
            description: null,
            descriptionPlain: null,
            typeOfPlace: null,
            region: null,
            latitude: null,
            longitude: null,
            attachments: [
              {
                fileId,
                role: 'place_photo',
                ordinal: 0,
                stagedByManifest: false,
              },
            ],
          },
        ],
        relatedPlacesToCreate: [],
        relatedSpeakersToCreate: [],
        skippedDuplicates: 0,
        audienceCounts: null,
        validRowCount: 1,
        mediaCounts: { stagedCount: 0, existingCount: 1, totalRefs: 1 },
      };
    }

    /** A timestamp comfortably past the retention window at `nowMs`. */
    const past = (nowMs: number) =>
      nowMs - UNREFERENCED_FILE_RETENTION_MS - 60_000;

    /**
     * A `files` row that no relation references is not always garbage. An
     * open import preview can name it by UUID, and another row can resolve to
     * the same stored object; neither is visible to the relation checks, on
     * SQLite or on the D1 batch path.
     */
    describe.each(['SQLite', 'D1'] as const)('on %s', (backend) => {
      const connect = (sqlite: Sqlite.Database) => connectAs(backend, sqlite);

      /**
       * An open (`previewed`) import manifest of community 1 whose places
       * row names `fileId` by UUID in a media cell.
       */
      function seedPreviewNaming(
        sqlite: Sqlite.Database,
        input: { sourceFileId: string; fileId: string; createdAtMs: number }
      ): void {
        sqlite
          .prepare(
            `INSERT INTO import_manifests(community_id,kind,status,created_by,source_file_name,source_file_id,mappings,normalized_rows,row_count,row_errors,staged_file_ids,result_summary,committed_at,created_at)
             VALUES(1,'places','previewed',NULL,'rows.csv',?,'{}',?,1,'[]','[]',NULL,NULL,?)`
          )
          .run(
            input.sourceFileId,
            JSON.stringify(rowsNaming(input.fileId)),
            input.createdAtMs
          );
      }

      it('keeps an upload that an open import preview names by UUID in a media cell, and reclaims it once that preview is no longer open', async () => {
        const { sqlite, nowMs } = seed();
        const createdAtMs = past(nowMs);
        // A media cell may name an existing file by UUID without the preview
        // listing it in `mediaFileIds`. For the uploader's own unattached
        // upload the preview accepts it and records it in its normalized rows
        // as `stagedByManifest: false`; `staged_file_ids` never names it.
        const namedId = '0b4b2c1a-7d3e-4f5a-9b8c-1d2e3f4a5b6c';
        const keys = {
          named: seedFile(sqlite, { id: namedId, createdAtMs }),
          sourceCsv: seedFile(sqlite, { id: 'source-csv', createdAtMs }),
          // Positive control: the same age, named by no preview.
          stale: seedFile(sqlite, { id: 'stale-staged', createdAtMs }),
        };
        seedPreviewNaming(sqlite, {
          sourceFileId: 'source-csv',
          fileId: namedId,
          createdAtMs,
        });
        const { objects, storage } = createByteStorage();
        for (const key of Object.values(keys)) {
          objects.set(key, Uint8Array.from([7, 8, 9]));
        }
        const db = connect(sqlite);
        const run = () =>
          runMaintenanceSweeps(db, {
            now: () => new Date(nowMs),
            log: vi.fn(),
            storage,
          });

        await run();

        expect(fileIds(sqlite)).toEqual([namedId, 'source-csv']);
        expect([...objects.keys()].sort()).toEqual(
          [keys.named, keys.sourceCsv].sort()
        );

        // The preview closes without committing: its hold ends with it, and
        // the next run reclaims the upload with its bytes.
        sqlite
          .prepare("UPDATE import_manifests SET status = 'discarded'")
          .run();
        await run();

        expect(fileIds(sqlite)).toEqual(['source-csv']);
        expect([...objects.keys()]).toEqual([keys.sourceCsv]);
      });

      it.each([
        {
          heldBy: 'an attached row has the same storage_key and path',
          candidate: { path: SHARED_OBJECT, storageKey: SHARED_OBJECT },
          survivor: { path: SHARED_OBJECT, storageKey: SHARED_OBJECT },
        },
        {
          heldBy:
            'an attached legacy row resolves to the object through path alone',
          candidate: { path: SHARED_OBJECT, storageKey: SHARED_OBJECT },
          survivor: { path: SHARED_OBJECT, storageKey: null },
        },
        {
          heldBy:
            'an attached row resolves to the object through its storage_key and the candidate is a legacy row',
          candidate: { path: SHARED_OBJECT, storageKey: null },
          survivor: {
            path: 'communities/1/media/attached',
            storageKey: SHARED_OBJECT,
          },
        },
      ])(
        'removes only the unreferenced row while $heldBy: the bytes stay',
        async ({ candidate, survivor }) => {
          const { sqlite, nowMs } = seed();
          const createdAtMs = past(nowMs);
          seedFile(sqlite, {
            id: 'stale-duplicate',
            createdAtMs,
            ...candidate,
          });
          seedFile(sqlite, { id: 'attached', createdAtMs, ...survivor });
          sqlite
            .prepare(
              `INSERT INTO attachments(community_id,file_id,owner_type,owner_id,role,ordinal,created_at)
               VALUES(1,'attached','story',7,'story_media',0,?)`
            )
            .run(createdAtMs);
          const { objects, storage } = createByteStorage();
          objects.set(SHARED_OBJECT, Uint8Array.from([4, 5, 6]));
          const cleanup = new MediaCleanupCoordinator(
            connect(sqlite),
            storage,
            {
              log: vi.fn(),
            }
          );
          const olderThan = new Date(nowMs);

          expect(await cleanup.sweepUnreferencedFiles({ olderThan })).toEqual({
            deletedCount: 0,
            failedCount: 0,
          });

          // The unreferenced row is gone; the object it resolved to is not,
          // because the attached row still resolves to it.
          expect(fileIds(sqlite)).toEqual(['attached']);
          expect(objects.has(SHARED_OBJECT)).toBe(true);

          // Once no row resolves to the object any more, the sweep takes its
          // bytes: the attached row is unreferenced now too.
          sqlite
            .prepare("DELETE FROM attachments WHERE file_id = 'attached'")
            .run();
          expect(await cleanup.sweepUnreferencedFiles({ olderThan })).toEqual({
            deletedCount: 1,
            failedCount: 0,
          });
          expect(fileIds(sqlite)).toEqual([]);
          expect(objects.has(SHARED_OBJECT)).toBe(false);
        }
      );

      it('removes two unreferenced rows that resolve to one object one per run, and takes the bytes with the last', async () => {
        const { sqlite, nowMs } = seed();
        const createdAtMs = past(nowMs);
        seedFile(sqlite, {
          id: 'stale-a',
          createdAtMs,
          path: SHARED_OBJECT,
          storageKey: SHARED_OBJECT,
        });
        seedFile(sqlite, {
          id: 'stale-b',
          createdAtMs,
          path: SHARED_OBJECT,
          storageKey: null,
        });
        const { objects, storage } = createByteStorage();
        objects.set(SHARED_OBJECT, Uint8Array.from([1]));
        const cleanup = new MediaCleanupCoordinator(connect(sqlite), storage, {
          log: vi.fn(),
        });
        const olderThan = new Date(nowMs);

        // The first row goes and leaves the bytes to the row that remains.
        expect(
          await cleanup.sweepUnreferencedFiles({ olderThan, limit: 1 })
        ).toEqual({ deletedCount: 0, failedCount: 0 });
        expect(fileIds(sqlite)).toHaveLength(1);
        expect(objects.has(SHARED_OBJECT)).toBe(true);

        // The last row to resolve to the object takes its bytes with it.
        expect(await cleanup.sweepUnreferencedFiles({ olderThan })).toEqual({
          deletedCount: 1,
          failedCount: 0,
        });
        expect(fileIds(sqlite)).toEqual([]);
        expect(objects.has(SHARED_OBJECT)).toBe(false);
      });
    });

    /**
     * The other side of that hold: the write that opens the preview. A
     * preview resolves the upload a media cell names by UUID before it
     * persists its rows, and nothing names the upload until the manifest
     * exists. The write itself must find every named file still in place, or
     * refuse without persisting anything. On SQLite the check runs inside the
     * preview's synchronous transaction; on D1 it is a guard on the batch's
     * file-row statements, where a statement that matches no row is no error.
     */
    describe.each(['SQLite', 'D1'] as const)(
      'a preview that names an upload by UUID, persisted on %s (#326)',
      (backend) => {
        const NAMED_ID = '7c1d2e3f-0a4b-4c5d-8e6f-708192a3b4c5';
        const DECLARED_ID = '9a8b7c6d-5e4f-4032-8171-625364a5b4c3';
        const SOURCE_ID = 'source-csv';
        const EDITOR_ID = 2;

        /** An editor of community 1: a role that may create a preview. */
        function seedEditor(sqlite: Sqlite.Database): void {
          const nowMs = Date.now();
          sqlite
            .prepare(
              `INSERT INTO users(id,email,password_hash,first_name,last_name,role,community_id,created_at,updated_at)
               VALUES(${EDITOR_ID},'sweep-editor@example.test','anchor-hash','Sweep','Editor','editor',1,?,?)`
            )
            .run(nowMs, nowMs);
        }

        /**
         * An upload a preview may hold as declared staged media: active,
         * checksummed, uploaded by the editor and attached to nothing.
         */
        function seedDeclaredUpload(
          sqlite: Sqlite.Database,
          createdAtMs: number
        ): string {
          const key = `communities/1/media/${DECLARED_ID}`;
          sqlite
            .prepare(
              `INSERT INTO files(id,filename,original_name,path,storage_key,url,mime_type,size,byte_size,checksum,community_id,uploaded_by,is_active,created_at,updated_at)
               VALUES(?,?,?,?,?,?,'image/png',3,3,'declared-checksum',1,${EDITOR_ID},1,?,?)`
            )
            .run(
              DECLARED_ID,
              DECLARED_ID,
              'declared.png',
              key,
              key,
              `/v2/media/${DECLARED_ID}`,
              createdAtMs,
              createdAtMs
            );
          return key;
        }

        function setup() {
          const { sqlite, nowMs } = seed();
          const createdAtMs = past(nowMs);
          seedEditor(sqlite);
          const keys = {
            named: seedFile(sqlite, { id: NAMED_ID, createdAtMs }),
            declared: seedDeclaredUpload(sqlite, createdAtMs),
          };
          const { objects, storage } = createByteStorage();
          for (const key of Object.values(keys)) {
            objects.set(key, Uint8Array.from([1]));
          }
          const repository = new ImportsRepository(connectAs(backend, sqlite));
          return {
            sqlite,
            nowMs,
            keys,
            objects,
            repository,
            cleanup: new MediaCleanupCoordinator(
              repository.connection,
              storage,
              { log: vi.fn() }
            ),
          };
        }

        /**
         * What the service passes to persist a preview whose one row names
         * `NAMED_ID`.
         */
        function previewInput(
          fixture: ReturnType<typeof setup>,
          extra: Partial<CreatePreviewManifestInput> = {}
        ): CreatePreviewManifestInput {
          return {
            communityId: 1,
            actorId: EDITOR_ID,
            kind: 'places',
            sourceFileName: 'rows.csv',
            sourceFile: {
              id: SOURCE_ID,
              storageKey: `communities/1/imports/${SOURCE_ID}`,
              originalName: 'rows.csv',
              mimeType: 'text/csv',
              byteSize: 3,
              checksum: 'source-checksum',
            },
            stagedMediaFiles: [],
            mappings: {
              headerMappings: { name: 'name', photo: 'photo' },
              unmappedHeaders: [],
              duplicateStrategy: 'error',
            },
            normalizedRows: rowsNaming(NAMED_ID),
            rowCount: 1,
            rowErrors: [],
            stagedFileIds: [],
            now: new Date(fixture.nowMs),
            dailyLimitWindow: null,
            namedExistingFileIds: [NAMED_ID],
            ...extra,
          };
        }

        /** Rows only a persisted preview writes. */
        function previewWrites(sqlite: Sqlite.Database) {
          const count = (query: string) =>
            (sqlite.prepare(query).get() as { n: number }).n;
          return {
            // Its source CSV file row ...
            csvRows: count(
              `SELECT COUNT(*) AS n FROM files WHERE id = '${SOURCE_ID}'`
            ),
            // ... its manifest ...
            manifests: count('SELECT COUNT(*) AS n FROM import_manifests'),
            // ... and its `import.preview` audit entry.
            audits: count(
              "SELECT COUNT(*) AS n FROM audit_entries WHERE action = 'import.preview'"
            ),
          };
        }

        const NOTHING_PERSISTED = { csvRows: 0, manifests: 0, audits: 0 };

        /** The sweep under `fixture`, for these files only. */
        function sweep(fixture: ReturnType<typeof setup>, fileIds: string[]) {
          return fixture.cleanup.sweepUnreferencedFiles({
            fileIds,
            olderThan: new Date(fixture.nowMs),
          });
        }

        it('opens on the named upload, which the sweep then keeps with its bytes', async () => {
          const fixture = setup();
          expect(
            await fixture.repository.createPreviewManifest(
              previewInput(fixture)
            )
          ).toMatchObject({ status: 'created' });

          // The manifest is what holds the upload from now on: past the
          // retention window, the sweep keeps its row and its bytes.
          expect(await sweep(fixture, [NAMED_ID, SOURCE_ID])).toEqual({
            deletedCount: 0,
            failedCount: 0,
          });
          expect(fileIds(fixture.sqlite)).toEqual(
            [NAMED_ID, SOURCE_ID, DECLARED_ID].sort()
          );
          expect([...fixture.objects.keys()].sort()).toEqual(
            Object.values(fixture.keys).sort()
          );
        });

        it('is refused and persists nothing when the sweep reclaimed the named upload before the write', async () => {
          const fixture = setup();
          // After the preview resolved the upload and before its write. No
          // manifest names the upload yet, so the sweep takes it, row and
          // bytes.
          expect(await sweep(fixture, [NAMED_ID])).toEqual({
            deletedCount: 1,
            failedCount: 0,
          });

          expect(
            await fixture.repository.createPreviewManifest(
              previewInput(fixture)
            )
          ).toEqual({ status: 'named_file_unavailable' });

          // No manifest names a file that is gone, and nothing else was
          // written either: no source CSV row and no audit entry.
          expect(previewWrites(fixture.sqlite)).toEqual(NOTHING_PERSISTED);
          expect(fileIds(fixture.sqlite)).toEqual([DECLARED_ID]);
          expect([...fixture.objects.keys()]).toEqual([fixture.keys.declared]);
        });

        // Still there, but no longer an existing file of this community that
        // a preview may name.
        it.each([
          [
            'claimed by another preview',
            (sqlite: Sqlite.Database) =>
              sqlite
                .prepare('UPDATE files SET is_active = 0 WHERE id = ?')
                .run(NAMED_ID),
          ],
          [
            'restricted',
            (sqlite: Sqlite.Database) =>
              sqlite
                .prepare(
                  `UPDATE files SET cultural_restrictions = '{"accessLevel":"family"}' WHERE id = ?`
                )
                .run(NAMED_ID),
          ],
          [
            'moved to another community',
            (sqlite: Sqlite.Database) => {
              const nowMs = Date.now();
              sqlite
                .prepare(
                  `INSERT INTO communities(id,name,slug,created_at,updated_at) VALUES(2,'Sweep Other Nation','sweep-other-nation',?,?)`
                )
                .run(nowMs, nowMs);
              sqlite
                .prepare('UPDATE files SET community_id = 2 WHERE id = ?')
                .run(NAMED_ID);
            },
          ],
        ])(
          'is refused and persists nothing when the named upload was %s before the write',
          async (_changed, change) => {
            const fixture = setup();
            change(fixture.sqlite);

            expect(
              await fixture.repository.createPreviewManifest(
                previewInput(fixture)
              )
            ).toEqual({ status: 'named_file_unavailable' });
            expect(previewWrites(fixture.sqlite)).toEqual(NOTHING_PERSISTED);
          }
        );

        // A declared upload is held by the same write. A D1 batch commits
        // what ran before a statement that matches no row, so the hold must
        // depend on the same verdict as the file rows: held here, it would
        // belong to a manifest that was never written.
        it('holds no declared upload either when a named upload is gone: the write is all or nothing', async () => {
          const fixture = setup();
          expect(await sweep(fixture, [NAMED_ID])).toEqual({
            deletedCount: 1,
            failedCount: 0,
          });

          expect(
            await fixture.repository.createPreviewManifest(
              previewInput(fixture, {
                adoptedMediaFileIds: [DECLARED_ID],
                stagedFileIds: [DECLARED_ID],
              })
            )
          ).toEqual({ status: 'named_file_unavailable' });

          expect(previewWrites(fixture.sqlite)).toEqual(NOTHING_PERSISTED);
          // The declared upload is exactly as it was: still the editor's
          // active staging upload, held by nothing.
          expect(fileIds(fixture.sqlite)).toEqual([DECLARED_ID]);
          expect(
            (
              fixture.sqlite
                .prepare('SELECT is_active FROM files WHERE id = ?')
                .get(DECLARED_ID) as { is_active: number }
            ).is_active
          ).toBe(1);
        });
      }
    );

    it('looks the rows that still resolve to an object up through the storage_key and path indexes, never a scan of files', async () => {
      // One lookup runs per swept file. A scan of `files` there would read the
      // whole table on D1 against the daily rows-read budget.
      const { sqlite, nowMs } = seed();
      const createdAtMs = nowMs - UNREFERENCED_FILE_RETENTION_MS - 60_000;
      seedFile(sqlite, {
        id: 'stale-duplicate',
        createdAtMs,
        path: SHARED_OBJECT,
        storageKey: SHARED_OBJECT,
      });
      seedFile(sqlite, {
        id: 'attached',
        createdAtMs,
        path: SHARED_OBJECT,
        storageKey: SHARED_OBJECT,
      });
      sqlite
        .prepare(
          `INSERT INTO attachments(community_id,file_id,owner_type,owner_id,role,ordinal,created_at)
           VALUES(1,'attached','story',7,'story_media',0,?)`
        )
        .run(createdAtMs);
      const { objects, storage } = createByteStorage();
      objects.set(SHARED_OBJECT, Uint8Array.from([1]));
      const statements: Array<{ sql: string; params: unknown[] }> = [];
      const db = drizzle(sqlite, {
        logger: { logQuery: (sql, params) => statements.push({ sql, params }) },
      });

      await new MediaCleanupCoordinator(db, storage, {
        log: vi.fn(),
      }).sweepUnreferencedFiles({ olderThan: new Date(nowMs) });

      const lookup = statements.find(({ sql }) =>
        /^select "id" from "files" where \("files"\."storage_key" = \? or "files"\."path" = \?\) limit \?/.test(
          sql
        )
      );
      expect(lookup).toBeDefined();
      const details = (
        sqlite
          .prepare(`EXPLAIN QUERY PLAN ${lookup!.sql}`)
          .all(...lookup!.params) as Array<{ detail: string }>
      ).map((row) => row.detail);
      expect(
        details.every((detail) => !/SCAN files/i.test(detail)),
        details.join(' | ')
      ).toBe(true);
      for (const index of ['files_storage_key_idx', 'files_path_idx']) {
        expect(
          details.some((detail) => detail.includes(index)),
          details.join(' | ')
        ).toBe(true);
      }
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
