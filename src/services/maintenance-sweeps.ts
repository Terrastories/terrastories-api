import { CommunityErasureService } from './community-erasure.service.js';
import type { ErasureRecordStore } from './erasure-record-store.js';
/**
 * Scheduled maintenance sweeps for the hourly Workers cron and the Node
 * unref'd interval (§6.7 §6.8): scrub expired audit network metadata, delete
 * expired session rows and delete spent, non-blocking throttle rows. Each of
 * the three jobs runs as exactly one row-capped D1 statement
 * (`MAINTENANCE_SWEEP_ROW_LIMIT`) in its own try/catch, so one failing job
 * never blocks the other two, the orphan sweep or the response path. These
 * three jobs touch no bytes — only audit/session/throttle rows — so
 * `ORPHAN_SWEEP_PAUSED` (the storage-restore hold for byte deletion)
 * deliberately does not pause them.
 *
 * Byte-touching jobs join them once a storage adapter is supplied — community
 * erasure (with `erasureStore`), expired export artifact cleanup (§7) and the
 * unreferenced-file sweep (#326) — each in its own try/catch. The last one
 * deletes `files` rows that no relation references — never-attached staged
 * uploads — together with their bytes once the rows are older than
 * `UNREFERENCED_FILE_RETENTION_MS`. It deletes master media bytes, so it is
 * skipped while the same restore hold is set.
 */
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { Database } from '../db/index.js';
import type { WorkersPlan } from '../config/v2-runtime.js';
import { scrubExpiredAuditNetworkMetadata } from '../repositories/audit-entry.repository.js';
import { HonoAuthRepository } from '../repositories/hono-auth.repository.js';
import { CommunitySovereigntyRepository } from '../repositories/community-sovereignty.repository.js';
import { CommunityExportRepository } from '../repositories/community-export.repository.js';
import { CommunityExportService } from './community-export.service.js';
import type { FoundationStorage } from './hono-foundation.service.js';
import { MediaCleanupCoordinator } from './media-cleanup.service.js';
import { MAINTENANCE_SWEEP_ROW_LIMIT } from '../shared/maintenance-sweep.js';

/** Named delay before the first maintenance sweep after a Node boot. */
// Offset from the interval so the one-shot and the first interval tick never
// fire together and double one hour's row cap.
export const MAINTENANCE_SWEEP_FIRST_DELAY_MS = 30 * 60 * 1000; // 30 min

/** Named interval between maintenance sweeps on the Node server. */
export const MAINTENANCE_SWEEP_INTERVAL_MS = 60 * 60 * 1000; // 1 h

/**
 * Named retention window for unreferenced `files` rows (#326). A file staged
 * through `POST /v2/media` or the direct-upload flow is private staging until
 * it is attached. If it is never attached and never held by an import
 * preview, the maintenance sweep reclaims its row and its bytes once it is
 * this old; a younger one is left alone. The window is all the time a client
 * has between staging a file and attaching it (or listing it in an import
 * preview), so it is a day — the orphan sweep's grace window,
 * `ORPHAN_SWEEP_GRACE_MS` — not a sweep interval.
 */
export const UNREFERENCED_FILE_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 h

/**
 * Named per-run bound for the Node sweep: the row cap every other maintenance
 * job runs under. This job is not one statement — each swept file is its own
 * guarded delete plus one storage delete — so the cap also bounds the bytes
 * one run deletes. Unreferenced rows beyond it wait for the next tick.
 *
 * The bound covers what a run deletes, not what it reads: the candidate
 * query evaluates the reference checks against every `files` row older than
 * the window until the limit is reached, so its cost grows with the file
 * count. On Node that is one hourly query; on D1 it is rows read against the
 * daily quota (see `WORKER_UNREFERENCED_FILE_SWEEP_LIMIT`).
 */
export const UNREFERENCED_FILE_SWEEP_LIMIT = MAINTENANCE_SWEEP_ROW_LIMIT;

/**
 * Named per-run bound on the Workers hourly cron, Free plan. A swept file
 * costs one D1 delete and one R2 delete, after one R2 hold check and one D1
 * candidate query. The hourly invocation already spends up to 46 D1 queries
 * there — the orphan sweep's 40-operation budget, three row-sweep statements
 * and three statements for one export — of the 50 a Free invocation allows
 * (docs/WORKERS-PAID-PROFILE.md §2), so two files keep the run at 49. The
 * limit does not bound the candidate query's rows read: that one query
 * visits every `files` row older than the window, so on D1 its rows read
 * grow with the file count, not with this limit.
 */
export const WORKER_UNREFERENCED_FILE_SWEEP_LIMIT = 2;

/**
 * Named per-run bound on the Workers hourly cron, Paid plan. Paid allows
 * 1,000 D1 queries per invocation; a pure-reference orphan run spends about
 * 834 of them, which leaves room for the three row sweeps, one export and
 * the 51 queries 50 files cost.
 * SPEC-V2 §5 (amended 2026-11-24 in #302) approves the Paid profile; active
 * only with WORKERS_PLAN=paid.
 */
export const WORKER_PAID_UNREFERENCED_FILE_SWEEP_LIMIT = 50;

export function workerUnreferencedFileSweepLimit(
  plan: WorkersPlan = 'free'
): number {
  return plan === 'paid'
    ? WORKER_PAID_UNREFERENCED_FILE_SWEEP_LIMIT
    : WORKER_UNREFERENCED_FILE_SWEEP_LIMIT;
}

export interface RunMaintenanceSweepsOptions {
  /** Clock seam; defaults to the wall clock. */
  now?: () => Date;
  /** Content-free operator log sink; defaults to console.warn. */
  log?: (message: string) => void;
  /**
   * Storage adapter for the byte-touching jobs: per-object expired export
   * artifact cleanup (§7) and the unreferenced-file sweep. Neither runs
   * without it.
   */
  storage?: FoundationStorage;
  erasureStore?: ErasureRecordStore;
  /** Optional batch limit for expired export cleanup. */
  exportSweepLimit?: number;
  /** Workers uses its dedicated minute tick to preserve the hourly R2 budget. */
  sovereigntyNotices?: boolean;
  /**
   * Explicit restore hold (`ORPHAN_SWEEP_PAUSED=true` in the entrypoint
   * environment). While it is set, the unreferenced-file sweep is skipped,
   * exactly like the orphan sweep. The storage `system/orphan-sweep-hold`
   * marker is honoured through `storage`.
   */
  sweepPaused?: boolean;
  /**
   * Optional per-run bound for the unreferenced-file sweep; defaults to
   * `UNREFERENCED_FILE_SWEEP_LIMIT`. The Workers cron passes
   * `workerUnreferencedFileSweepLimit(plan)`.
   */
  unreferencedFileSweepLimit?: number;
}

/**
 * Run the maintenance sweeps. Each job's failure is logged content-free (the
 * job name only — never identifiers, keys or content) and never rethrown: a
 * failing sweep must not break the scheduled invocation.
 */
export async function runMaintenanceSweeps(
  database: Database | DrizzleD1Database,
  options: RunMaintenanceSweepsOptions = {}
): Promise<void> {
  const now = options.now ?? (() => new Date());
  const log =
    options.log ??
    ((message: string) => {
      // eslint-disable-next-line no-console -- operator channel; content-free
      console.warn(message);
    });
  const auth = new HonoAuthRepository(database);
  const nowDate = now();
  const nowMs = nowDate.getTime();

  if (options.sovereigntyNotices !== false) {
    try {
      await new CommunitySovereigntyRepository(database).applyDueWithdrawals(
        nowDate
      );
    } catch {
      log('maintenance: sovereignty notice sweep failed');
    }
  }
  try {
    await scrubExpiredAuditNetworkMetadata(database, { now: nowDate });
  } catch {
    log('maintenance: audit metadata sweep failed');
  }
  try {
    await auth.sweepExpiredSessions(nowMs);
  } catch {
    log('maintenance: session sweep failed');
  }
  try {
    await auth.sweepAuthThrottle(nowMs);
  } catch {
    log('maintenance: auth throttle sweep failed');
  }
  if (options.storage && options.erasureStore) {
    try {
      await new CommunityErasureService(
        new CommunitySovereigntyRepository(database),
        options.storage,
        options.erasureStore
      ).sweep(nowDate);
    } catch {
      log('maintenance: community erasure sweep failed');
    }
  }
  if (options.storage) {
    try {
      const exportService = new CommunityExportService(
        new CommunityExportRepository(database),
        options.storage,
        { now: () => nowDate }
      );
      await exportService.cleanupExpiredExports({
        limit: options.exportSweepLimit,
      });
    } catch {
      log('maintenance: expired export sweep failed');
    }
  }
  // Last, so a run that exhausts a platform budget here has already done the
  // row-only jobs and the export cleanup.
  if (options.storage) {
    try {
      const cleanup = new MediaCleanupCoordinator(database, options.storage, {
        log,
        sweepPaused: options.sweepPaused,
      });
      // The orphan sweep's own restore hold: until a restore's state is
      // verified, a file row can merely look unreferenced, so no master media
      // bytes are deleted while an operator holds the sweep.
      if (await cleanup.restoreHoldActive()) {
        log('maintenance: unreferenced file sweep hold; sweep skipped');
      } else {
        await cleanup.sweepUnreferencedFiles({
          olderThan: new Date(nowMs - UNREFERENCED_FILE_RETENTION_MS),
          limit:
            options.unreferencedFileSweepLimit ?? UNREFERENCED_FILE_SWEEP_LIMIT,
        });
      }
    } catch {
      log('maintenance: unreferenced file sweep failed');
    }
  }
}

export interface ScheduleMaintenanceSweepsOptions {
  firstDelayMs?: number;
  intervalMs?: number;
  /** Test-only seam: the timer factories the delays are wired to. */
  setTimeoutFn?: (callback: () => void, ms: number) => NodeJS.Timeout;
  setIntervalFn?: (callback: () => void, ms: number) => NodeJS.Timeout;
}

export interface ScheduledMaintenanceSweeps {
  /** The one-shot first sweep; fires MAINTENANCE_SWEEP_FIRST_DELAY_MS after boot. */
  first: NodeJS.Timeout;
  /** The recurring sweep; fires every MAINTENANCE_SWEEP_INTERVAL_MS. */
  interval: NodeJS.Timeout;
}

/**
 * Wire the first delayed sweep and the recurring interval; both are unref'd
 * so they never hold the Node process open. The injected timer factories are
 * for tests only.
 */
export function scheduleMaintenanceSweeps(
  run: () => void,
  options: ScheduleMaintenanceSweepsOptions = {}
): ScheduledMaintenanceSweeps {
  const setTimeoutFn = options.setTimeoutFn ?? setTimeout;
  const setIntervalFn = options.setIntervalFn ?? setInterval;
  const first = setTimeoutFn(
    run,
    options.firstDelayMs ?? MAINTENANCE_SWEEP_FIRST_DELAY_MS
  );
  first.unref?.();
  const interval = setIntervalFn(
    run,
    options.intervalMs ?? MAINTENANCE_SWEEP_INTERVAL_MS
  );
  interval.unref?.();
  return { first, interval };
}
