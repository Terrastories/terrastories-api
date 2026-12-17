/**
 * Process-kill recovery (#149, S17): the real Node server runs as a child
 * process over a file SQLite database and a local media root, is SIGKILLed
 * while an upload and an import commit are in flight, and is restarted on the
 * same state. On restart the database must pass `PRAGMA integrity_check`, the
 * import manifest must be all-or-nothing, the restart-safe orphan sweep must
 * remove the partial upload bytes and journal, and the app must serve requests.
 *
 * The server is spawned with `--import tsx` so the child process IS the
 * server: the `tsx` CLI launcher forks a separate Node process that SIGKILL
 * cannot reach, which would leave the real server alive (answering the
 * "restarted" readiness probes and cleaning up after itself). Every kill is
 * followed by a port-refusal assertion before any restart on the same port.
 *
 * The kill points are observed, not assumed: the upload request is a stream
 * this test keeps open with its `.tmp-*` staging file on disk, and the
 * import commit is killed only once its rollback journal carries the valid
 * header magic and the database file has grown past its pre-commit size —
 * i.e. SQLite's commit phase (syncJournal writes the header under the
 * EXCLUSIVE lock, then dirty pages are written to the database file) is
 * provably under way, so the restart must exercise real hot-journal
 * rollback. A writer merely blocked on a lock (zero journal header, pages
 * still only in cache) would prove nothing, so no such state is used.
 *
 * Nothing can stop the server between observing that state and SIGKILL, so a
 * paused test process could let a healthy commit finish and delete its
 * journal first. The import scenario therefore runs in bounded attempts:
 * an attempt counts only if the journal is still present (with its valid
 * header and a grown database file) after the process exit; a server that
 * finished first is recorded, its state discarded, and the scenario retried
 * from a clean state. The test fails only if no attempt lands in the window.
 *
 * The orphan sweep runs through a coordinator in this test process against
 * the real storage root and database, not inside the restarted server: the
 * production server deliberately does not sweep at startup (first sweep
 * after ORPHAN_SWEEP_FIRST_DELAY_MS, plus the grace window), so the
 * restarted server proves serving and database rollback while the
 * coordinator invocation proves the restart-safe sweeper reclaims the
 * crashed upload's bytes and journal.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, it } from 'vitest';
import { communitiesSqlite } from '../../src/db/schema/communities.js';
import { usersSqlite } from '../../src/db/schema/users.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';
import { normalizeSearchText } from '../../src/shared/utils/search-normalize.js';
import { sha256Hex } from '../helpers/raw-upload.js';
import { argon2Seed, makeDerivedKey } from './auth-test-utils.js';

const PUBLIC_ORIGIN = 'https://api.terrastories.org';
const DERIVED_KEY = makeDerivedKey();
const USERNAME = 'kill_editor';
const PNG_HEAD = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

/** SQLite rollback-journal header magic (aJournalMagic in sqlite3.c). */
const JOURNAL_MAGIC = Buffer.from([
  0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7,
]);

const children = new Set<ChildProcess>();
let workDir = '';

interface ServerOptions {
  dbPath: string;
  storageRoot: string;
  port: number;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 20_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startServer(options: ServerOptions): Promise<{
  child: ChildProcess;
  base: string;
}> {
  const stderr: string[] = [];
  // `--import tsx` registers the TypeScript loader in this process, so the
  // spawned child is itself the server and SIGKILL reaches it directly. The
  // tsx CLI (node_modules/tsx/dist/cli.mjs) instead forks a grandchild Node
  // process; SIGKILL to the launcher cannot be forwarded and the server
  // would survive every kill below.
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/hono-server.ts'],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'production',
        HONO_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
        BOOTSTRAP_SECRET: 'b'.repeat(48),
        JWT_SECRET: 'j'.repeat(48),
        SESSION_SECRET: 's'.repeat(48),
        DATABASE_URL: options.dbPath,
        HONO_PORT: String(options.port),
        HONO_STORAGE_ROOT: options.storageRoot,
        AUTH_SERVER_SECRET: 'e'.repeat(48),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    }
  );
  children.add(child);
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk.toString());
    if (stderr.length > 50) stderr.shift();
  });
  const base = `http://127.0.0.1:${options.port}`;
  try {
    // Race readiness against early exit: a child that died at startup (for
    // example EADDRINUSE from a surviving predecessor) must fail here with
    // its stderr, not be masked by whatever answers on the port.
    await Promise.race([
      waitFor(
        async () => (await fetch(`${base}/ready`)).status === 200,
        'hono-server readiness'
      ),
      once(child, 'exit').then(([code, signal]) => {
        throw new Error(
          `hono-server exited before becoming ready (code=${String(code)}, signal=${String(signal)})\nserver stderr:\n${stderr.join('')}`
        );
      }),
    ]);
  } catch (error) {
    await killAndWait(child);
    throw new Error(`${String(error)}\nserver stderr:\n${stderr.join('')}`, {
      cause: error,
    });
  }
  return { child, base };
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    children.delete(child);
    return;
  }
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  children.delete(child);
}

function portRefusesConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (refused: boolean) => {
      socket.destroy();
      resolve(refused);
    };
    socket.once('connect', () => done(false));
    socket.once('error', () => done(true));
    socket.setTimeout(1_000, () => done(false));
  });
}

/**
 * Prove the killed server is really gone before restarting on the same
 * port: a surviving process would answer the restart's readiness probes and
 * silently invalidate every recovery assertion that follows.
 */
async function assertPortClosed(port: number): Promise<void> {
  await waitFor(
    () => portRefusesConnections(port),
    `port ${port} refusing connections after SIGKILL`,
    5_000
  );
}

afterEach(async () => {
  for (const child of [...children]) await killAndWait(child);
  if (workDir) rmSync(workDir, { recursive: true, force: true });
  workDir = '';
});

interface SeededState {
  dbPath: string;
  storageRoot: string;
  communityId: number;
  userId: number;
}

/** A fresh file database (all migrations) plus one active community and editor. */
async function prepareState(): Promise<SeededState> {
  workDir = mkdtempSync(path.join(tmpdir(), 'tsapi-kill-recovery-'));
  const dbPath = path.join(workDir, 'app.db');
  const storageRoot = path.join(workDir, 'uploads');
  await mkdir(storageRoot);
  const sqlite = new Sqlite(dbPath);
  sqlite.pragma('foreign_keys = ON');
  try {
    // The hot-journal rollback below relies on rollback-journal mode
    // (SQLite's default `delete` journal), where a killed commit leaves a
    // `<db>-journal` file the next connection replays.
    expect(sqlite.pragma('journal_mode')).toEqual([{ journal_mode: 'delete' }]);
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: 'src/db/migrations' });
    const [community] = await db
      .insert(communitiesSqlite)
      .values({ name: 'Kill Recovery', slug: 'kill-recovery', isActive: true })
      .returning({ id: communitiesSqlite.id });
    const [user] = await db
      .insert(usersSqlite)
      .values({
        ...(await argon2Seed(DERIVED_KEY)),
        passwordHash: 'legacy-hash',
        firstName: 'Kill',
        lastName: 'Recovery',
        isActive: true,
        role: 'editor',
        email: 'kill@example.test',
        emailNormalized: normalizeSearchText('kill@example.test'),
        username: USERNAME,
        usernameNormalized: USERNAME,
        communityId: community!.id,
      })
      .returning({ id: usersSqlite.id });
    return {
      dbPath,
      storageRoot,
      communityId: community!.id,
      userId: user!.id,
    };
  } finally {
    sqlite.close();
  }
}

async function login(base: string): Promise<string> {
  const response = await fetch(`${base}/v2/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: USERNAME, derivedKey: DERIVED_KEY }),
  });
  expect(response.status).toBe(200);
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

function integrityCheck(dbPath: string): void {
  const sqlite = new Sqlite(dbPath, { readonly: true });
  try {
    expect(sqlite.pragma('integrity_check')).toEqual([
      { integrity_check: 'ok' },
    ]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    sqlite.close();
  }
}

/** Run the production restart-safe sweep with a cutoff past fresh leftovers. */
async function sweepOnce(
  state: SeededState
): Promise<{ deletedCount: number; failedCount: number }> {
  const storage = await createLocalStorage(state.storageRoot);
  const sqlite = new Sqlite(state.dbPath);
  try {
    const cleanup = new MediaCleanupCoordinator(drizzle(sqlite), storage);
    // The production grace window protects in-flight uploads; a crashed
    // upload's bytes are only due after it. A cutoff in the future makes the
    // fresh leftovers of this test due without waiting out the window.
    const result = await cleanup.sweepOrphanObjects({
      olderThan: new Date(Date.now() + 60_000),
    });
    return {
      deletedCount: result.deletedCount,
      failedCount: result.failedCount,
    };
  } finally {
    sqlite.close();
  }
}

function storedKeys(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else out.push(path.relative(root, absolute).split(path.sep).join('/'));
    }
  };
  walk(root);
  return out;
}

describe('process kill recovery', () => {
  it('SIGKILL during an upload leaves a complete journal and sweeps partial bytes after restart', async () => {
    const state = await prepareState();
    const port = await freePort();
    const { child, base } = await startServer({ ...state, port });
    try {
      const cookie = await login(base);
      const communityId = state.communityId;
      const multipartDir = path.join(
        state.storageRoot,
        'communities',
        String(communityId),
        '.multipart'
      );

      // A small direct upload: one part, streamed slowly by this test.
      const total = 256 * 1024;
      const bytes = new Uint8Array(total);
      bytes.set(PNG_HEAD, 0);
      bytes.fill(0xab, PNG_HEAD.byteLength);
      const digest = sha256Hex(bytes);
      const create = await fetch(`${base}/v2/media/uploads`, {
        method: 'POST',
        headers: {
          cookie,
          origin: PUBLIC_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          filename: 'crash.png',
          contentType: 'image/png',
          size: total,
          sha256: digest,
          partSize: 16 * 1024 * 1024,
          partSha256: [digest],
        }),
      });
      expect(create.status).toBe(201);
      const session = (await create.json()) as { data: { id: string } };
      const journalPath = path.join(multipartDir, `${session.data.id}.json`);
      expect(existsSync(journalPath)).toBe(true);

      // Send the first chunk of the part and keep the request open: the
      // server is provably mid-write (its `.tmp-*` staging file exists).
      const request = http.request(
        `${base}/v2/media/uploads/${session.data.id}/parts/1`,
        {
          method: 'PUT',
          headers: {
            cookie,
            'content-length': String(total),
            'x-amz-checksum-sha256': Buffer.from(digest, 'hex').toString(
              'base64'
            ),
          },
        }
      );
      request.on('error', () => {});
      request.write(bytes.subarray(0, 64 * 1024));
      await waitFor(
        () =>
          existsSync(multipartDir) &&
          readdirSync(multipartDir).some(
            (name) =>
              name.startsWith('.tmp-') &&
              statSync(path.join(multipartDir, name)).size > 0
          ),
        'partial upload staging bytes'
      );
      const tmpName = readdirSync(multipartDir).find((name) =>
        name.startsWith('.tmp-')
      )!;
      const tmpPath = path.join(multipartDir, tmpName);
      expect(statSync(tmpPath).size).toBeGreaterThan(0);

      // Kill the server itself (not a launcher) while the request is still
      // open, and prove the port is dead before touching the client socket:
      // with the server gone, nothing can clean up after the abort, so the
      // partial staging bytes and the session journal must both survive
      // untouched until the sweep. (Destroying the request against a live
      // server would let its own error handler delete the staging file.)
      await killAndWait(child);
      await assertPortClosed(port);
      request.destroy();

      expect(existsSync(tmpPath)).toBe(true);
      // The journal is a complete record, never a half-written file.
      expect(existsSync(journalPath)).toBe(true);
      const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
        id: string;
      };
      expect(journal.id).toBe(session.data.id);

      const restarted = await startServer({ ...state, port });
      integrityCheck(state.dbPath);

      const sweep = await sweepOnce(state);
      expect(sweep.failedCount).toBe(0);
      // The sweep removes BOTH the partial staging bytes and the journal
      // left by the killed upload — not just one of them.
      expect(sweep.deletedCount).toBeGreaterThanOrEqual(2);
      expect(existsSync(tmpPath)).toBe(false);
      expect(existsSync(journalPath)).toBe(false);
      expect(readdirSync(multipartDir)).toEqual([]);
      expect(
        storedKeys(state.storageRoot).filter((key) => key.includes('/.tmp-'))
      ).toEqual([]);

      // The restarted app still serves both public and authenticated reads.
      expect((await fetch(`${restarted.base}/health`)).status).toBe(200);
      expect(
        (
          await fetch(`${restarted.base}/v2/auth/me`, {
            headers: { cookie },
          })
        ).status
      ).toBe(200);
    } finally {
      await killAndWait(child);
    }
  }, 90_000);

  it('SIGKILL mid import commit rolls back the manifest and bytes atomically, then commits after restart', async () => {
    // Bounded attempts: the 1 ms poll below can observe the hot journal and
    // still miss SIGKILLing inside it if this test process is paused before
    // the signal is sent — the healthy server finishes the commit and
    // deletes the journal in the gap. A miss is retried from a clean state;
    // only an attempt whose journal survives the kill proceeds to the
    // recovery assertions.
    const MAX_ATTEMPTS = 5;
    const missedAttempts: string[] = [];

    // Preview a places import through the real HTTP surface, sized so
    // the commit writes enough new pages that its commit phase — writing
    // the dirty pages to the database file after the journal header is
    // synced — spans many poll iterations, letting the kill below land
    // provably inside it. CSV imports are capped at 5,000 data rows
    // (MAX_CSV_ROWS), so the width comes from the rows instead: names
    // padded toward the 200-char limit plus a 1,200-char description
    // (stored twice, as HTML and plain text), keeping the CSV near 7 MiB
    // under the 10 MiB cap and the commit's dirty set near — but under —
    // the default 16 MiB page cache, so pages reach the file at commit
    // rather than in an earlier cache spill.
    const ROW_COUNT = 5_000;
    const placeName = (index: number) => {
      const token = `CrashPlace${index + 1}`;
      return token + 'x'.repeat(190 - token.length);
    };
    const description = 'y'.repeat(1_200);
    const csv = `name,description\n${Array.from(
      { length: ROW_COUNT },
      (_, index) => `${placeName(index)},${description}`
    ).join('\n')}\n`;

    let landedAttempt = false;
    for (
      let attempt = 1;
      attempt <= MAX_ATTEMPTS && !landedAttempt;
      attempt++
    ) {
      const state = await prepareState();
      const port = await freePort();
      const { child, base } = await startServer({ ...state, port });
      try {
        const cookie = await login(base);

        const form = new FormData();
        form.set('kind', 'places');
        form.set('file', new Blob([csv], { type: 'text/csv' }), 'places.csv');
        const preview = await fetch(`${base}/v2/imports/preview`, {
          method: 'POST',
          headers: { cookie, origin: PUBLIC_ORIGIN },
          body: form,
        });
        if (preview.status !== 201) {
          throw new Error(
            `preview failed ${preview.status}: ${await preview.text()}`
          );
        }
        const manifestId = ((await preview.json()) as { data: { id: number } })
          .data.id;

        // Database size with the preview committed and no transaction open.
        // The commit's inserts alone cannot grow the file from a cold cache
        // this size (dirty pages wait in cache until the commit phase), so
        // growth past this baseline is commit-phase page writing.
        const baselineDbSize = statSync(state.dbPath).size;
        const journalPath = `${state.dbPath}-journal`;

        let commitSettled = false;
        const commit = fetch(`${base}/v2/imports/${manifestId}/commit`, {
          method: 'POST',
          headers: { cookie, origin: PUBLIC_ORIGIN },
        })
          .then((response) => {
            commitSettled = true;
            return response;
          })
          .catch(() => {
            commitSettled = true;
            return null;
          });

        // Poll tightly for the provable mid-commit state: a journal whose
        // header carries the SQLite magic (syncJournal writes it only after
        // taking the EXCLUSIVE lock, immediately before dirty pages are
        // written to the database file — a writer merely blocked on a lock
        // still has a zero header and an untouched database file) AND a
        // database file larger than its pre-commit baseline (new pages are
        // already being written). SIGKILL on the first such observation
        // lands while the remaining pages are still being written.
        let hotSeen = false;
        let missedReason: string | null = null;
        let journalFd: number | null = null;
        const journalHeader = Buffer.alloc(JOURNAL_MAGIC.length);
        try {
          const deadline = Date.now() + 60_000;
          while (true) {
            if (child.exitCode !== null || child.signalCode !== null) {
              missedReason =
                'server exited before the commit kill point was reached';
              break;
            }
            if (commitSettled) {
              missedReason =
                'import commit finished before the hot-journal state was observed';
              break;
            }
            if (Date.now() > deadline) {
              missedReason =
                'timed out waiting for the mid-commit journal state';
              break;
            }
            if (journalFd === null && existsSync(journalPath)) {
              try {
                journalFd = openSync(journalPath, 'r');
              } catch {
                // Racing commit cleanup; retry on the next iteration.
              }
            }
            let magicSeen = false;
            if (journalFd !== null) {
              try {
                magicSeen =
                  readSync(
                    journalFd,
                    journalHeader,
                    0,
                    JOURNAL_MAGIC.length,
                    0
                  ) === JOURNAL_MAGIC.length &&
                  journalHeader.equals(JOURNAL_MAGIC);
              } catch {
                magicSeen = false;
              }
            }
            const dbSizeNow = statSync(state.dbPath).size;
            if (magicSeen && dbSizeNow > baselineDbSize) {
              hotSeen = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
        } finally {
          if (journalFd !== null) closeSync(journalFd);
        }

        // Snapshot before signalling: after SIGKILL the commit fetch settles
        // with the socket error, so `commitSettled` alone cannot afterwards
        // distinguish a kill that landed mid-commit from one that arrived
        // after a healthy finish. The surviving journal below can.
        const settledBeforeKill = commitSettled;
        const childAliveBeforeKill =
          child.exitCode === null && child.signalCode === null;

        if (!hotSeen || settledBeforeKill || !childAliveBeforeKill) {
          missedAttempts.push(
            `attempt ${attempt}/${MAX_ATTEMPTS}: missed hot window before SIGKILL (${
              missedReason ??
              `settledBeforeKill=${settledBeforeKill}, childAliveBeforeKill=${childAliveBeforeKill}`
            })`
          );
          await killAndWait(child);
          await commit;
          continue;
        }

        await killAndWait(child);
        await commit;
        await assertPortClosed(port);

        // Confirm the kill landed mid-commit, not at a lock and not after a
        // healthy finish: the journal still exists after the process exit,
        // still carries its valid header, AND the database file on disk is
        // larger than before the commit — new pages reached the file while
        // the journal was hot, so only hot-journal rollback can undo them.
        // A finished commit deletes its journal, so a missing journal here
        // means the server won the race (e.g. this process was paused between
        // the poll and the signal) — discard this attempt and retry clean.
        const journalExistsAfterKill = existsSync(journalPath);
        let journalMagicAfterKill = false;
        let dbSizeAfterKill = baselineDbSize;
        if (journalExistsAfterKill) {
          const headerAfterKill = Buffer.alloc(JOURNAL_MAGIC.length);
          const fdAfterKill = openSync(journalPath, 'r');
          try {
            journalMagicAfterKill =
              readSync(
                fdAfterKill,
                headerAfterKill,
                0,
                JOURNAL_MAGIC.length,
                0
              ) === JOURNAL_MAGIC.length &&
              headerAfterKill.equals(JOURNAL_MAGIC);
          } finally {
            closeSync(fdAfterKill);
          }
          dbSizeAfterKill = statSync(state.dbPath).size;
        }
        const killLandedInHotWindow =
          !settledBeforeKill &&
          journalExistsAfterKill &&
          journalMagicAfterKill &&
          dbSizeAfterKill > baselineDbSize;

        if (!killLandedInHotWindow) {
          missedAttempts.push(
            `attempt ${attempt}/${MAX_ATTEMPTS}: SIGKILL missed hot window (settledBeforeKill=${settledBeforeKill}, journalExistsAfterKill=${journalExistsAfterKill}, journalMagicAfterKill=${journalMagicAfterKill}, dbSizeAfterKill=${dbSizeAfterKill}, baselineDbSize=${baselineDbSize})`
          );
          continue;
        }

        expect(journalExistsAfterKill).toBe(true);
        expect(journalMagicAfterKill).toBe(true);
        expect(dbSizeAfterKill).toBeGreaterThan(baselineDbSize);

        // Restart: the server's first database access replays the hot
        // journal, rolling the database back to its pre-commit pages.
        const restarted = await startServer({ ...state, port });
        expect(existsSync(journalPath)).toBe(false);
        integrityCheck(state.dbPath);

        const sqlite = new Sqlite(state.dbPath);
        try {
          const manifest = sqlite
            .prepare(
              'SELECT status, committed_at FROM import_manifests WHERE id = ?'
            )
            .get(manifestId) as
            { status: string; committed_at: number | null } | undefined;
          // The killed transaction is fully rolled back: still previewed,
          // with no half-written committed_at.
          expect(manifest).toEqual({ status: 'previewed', committed_at: null });
          expect(
            sqlite
              .prepare(
                'SELECT COUNT(*) AS n FROM places WHERE community_id = ?'
              )
              .get(state.communityId)
          ).toEqual({ n: 0 });
        } finally {
          sqlite.close();
        }

        // The same manifest commits cleanly after the restart.
        const recommit = await fetch(
          `${base}/v2/imports/${manifestId}/commit`,
          {
            method: 'POST',
            headers: { cookie, origin: PUBLIC_ORIGIN },
          }
        );
        expect(recommit.status).toBe(200);
        const committed = (await recommit.json()) as {
          data: { status: string };
        };
        expect(committed.data.status).toBe('committed');
        integrityCheck(state.dbPath);
        const sqliteAfter = new Sqlite(state.dbPath, { readonly: true });
        try {
          expect(
            sqliteAfter
              .prepare(
                'SELECT COUNT(*) AS n FROM places WHERE community_id = ?'
              )
              .get(state.communityId)
          ).toEqual({ n: ROW_COUNT });
        } finally {
          sqliteAfter.close();
        }
        expect((await fetch(`${restarted.base}/health`)).status).toBe(200);
        landedAttempt = true;
      } finally {
        await killAndWait(child);
        if (!landedAttempt) {
          // Missed attempt (or a recovery assertion failure): discard this
          // attempt's state so a retry starts clean. A landed attempt keeps
          // its directory for the assertions above; `afterEach` removes it.
          if (workDir) rmSync(workDir, { recursive: true, force: true });
          workDir = '';
        }
      }
    }

    if (!landedAttempt) {
      throw new Error(
        `SIGKILL never landed in the hot-journal window after ${MAX_ATTEMPTS} attempts:\n${missedAttempts.join('\n')}`
      );
    }
  }, 180_000);
});
