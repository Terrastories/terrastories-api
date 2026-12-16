/**
 * Process-kill recovery (#149, S17): the real Node server runs as a child
 * process over a file SQLite database and a local media root, is SIGKILLed
 * while an upload and an import commit are in flight, and is restarted on the
 * same state. On restart the database must pass `PRAGMA integrity_check`, the
 * import manifest must be all-or-nothing, the restart-safe orphan sweep must
 * remove the partial upload bytes and journal, and the app must serve requests.
 *
 * The kill points are deterministic, not timed: the upload request is a stream
 * this test keeps open, and the import commit is held at its SQLite commit
 * boundary by a read transaction from the test process (rollback-journal mode,
 * where a pending writer waits for readers at commit) until the kill lands.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { createServer } from 'node:net';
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
  const child = spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'src/hono-server.ts'],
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
    await waitFor(
      async () => (await fetch(`${base}/ready`)).status === 200,
      'hono-server readiness'
    );
  } catch (error) {
    child.kill('SIGKILL');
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
    // The commit-boundary kill below relies on a pending writer waiting for a
    // reader at commit, which only holds in rollback-journal mode.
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

      await killAndWait(child);
      request.destroy();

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
      expect(sweep.deletedCount).toBeGreaterThan(0);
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
    const state = await prepareState();
    const port = await freePort();
    const { child, base } = await startServer({ ...state, port });
    try {
      const cookie = await login(base);

      // Preview a small places import through the real HTTP surface.
      const csv = `name\n${Array.from(
        { length: 8 },
        (_, index) => `Crash Place ${index + 1}`
      ).join('\n')}\n`;
      const form = new FormData();
      form.set('kind', 'places');
      form.set('file', new Blob([csv], { type: 'text/csv' }), 'places.csv');
      const preview = await fetch(`${base}/v2/imports/preview`, {
        method: 'POST',
        headers: { cookie, origin: PUBLIC_ORIGIN },
        body: form,
      });
      expect(preview.status).toBe(201);
      const manifestId = ((await preview.json()) as { data: { id: number } })
        .data.id;

      // Hold a read transaction so the commit's transaction cannot reach
      // its EXCLUSIVE commit lock; it stays mid-transaction with a hot
      // journal until the kill.
      const reader = new Sqlite(state.dbPath);
      reader.exec('BEGIN');
      reader.prepare('SELECT id FROM communities LIMIT 1').all();
      const journalPath = `${state.dbPath}-journal`;
      try {
        const commit = fetch(`${base}/v2/imports/${manifestId}/commit`, {
          method: 'POST',
          headers: { cookie, origin: PUBLIC_ORIGIN },
        }).catch(() => null);
        await waitFor(
          () => existsSync(journalPath) && statSync(journalPath).size > 0,
          'hot SQLite journal from the committing transaction'
        );
        expect(child.exitCode).toBeNull();
        await killAndWait(child);
        await commit;
      } finally {
        reader.exec('ROLLBACK');
        reader.close();
      }

      // Restart and force rollback of the hot journal through readiness.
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
            .prepare('SELECT COUNT(*) AS n FROM places WHERE community_id = ?')
            .get(state.communityId)
        ).toEqual({ n: 0 });
      } finally {
        sqlite.close();
      }

      // The same manifest commits cleanly after the restart.
      const recommit = await fetch(`${base}/v2/imports/${manifestId}/commit`, {
        method: 'POST',
        headers: { cookie, origin: PUBLIC_ORIGIN },
      });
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
            .prepare('SELECT COUNT(*) AS n FROM places WHERE community_id = ?')
            .get(state.communityId)
        ).toEqual({ n: 8 });
      } finally {
        sqliteAfter.close();
      }
      expect((await fetch(`${restarted.base}/health`)).status).toBe(200);
    } finally {
      await killAndWait(child);
    }
  }, 90_000);
});
