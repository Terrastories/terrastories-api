/**
 * Issue #149 (S16): Workers D1/R2 failure injection through the real worker
 * bundle under workerd.
 *
 * A gateway module wraps the real `src/worker.ts` entrypoint and proxies the
 * `DB` and `MEDIA` bindings. A `GET /__fault__?d1=1&r2Put=1` request to the
 * gateway (handled before the worker ever sees it) toggles the faults for
 * that isolate; omitting both parameters recovers. The faults are thrown at
 * the binding boundary a real D1/R2 outage would hit — `prepare`/`batch` on
 * D1, `put` on R2 for community media keys — and the assertions run against
 * the app's HTTP responses plus the real D1/R2 state read back through the
 * test process's own bindings.
 *
 * Contracts proven (SPEC-V2 §7: an authenticated request fails closed when
 * authoritative state is unreadable):
 * - D1 exception: protected routes answer a content-free 503, write nothing,
 *   and recover to normal responses once the fault clears. `/health` stays
 *   up (liveness is not a dependency), `/ready` does not. The fault is
 *   injected three ways: synchronously at `prepare`, asynchronously at
 *   statement execution (`run`/`all`/`first`/`raw`/`batch`), and selectively
 *   on session-table statements only — the last leaves the sovereignty guard
 *   and pre-auth public routes passing, isolating the `/v2/*` auth gate.
 * - R2 `put` failure during a raw media upload: the upload fails with 500,
 *   no `files` row is left behind, and no object or multipart journal is
 *   orphaned in the bucket. Clearing the fault makes the same upload
 *   succeed end to end.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Miniflare } from 'miniflare';
import { expect, it } from 'vitest';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';

const GATEWAY = `
import worker from './src/worker.js';
const fault = { d1: false, d1Exec: false, d1Auth: false, r2Put: false };
const dbProxies = new WeakMap();
const bucketProxies = new WeakMap();
const stmtSql = new WeakMap();
const stmtTargets = new WeakMap();
function shouldFailExec(sql) {
  return (
    fault.d1Exec ||
    (fault.d1Auth && /"sessions"/.test(String(sql ?? '')))
  );
}
function wrapStatement(stmt, sql) {
  if (!stmt || typeof stmt !== 'object') return stmt;
  const proxy = new Proxy(stmt, {
    get(target, key, receiver) {
      if (key === 'bind') {
        return (...args) => wrapStatement(target.bind(...args), sql);
      }
      if (
        shouldFailExec(sql) &&
        (key === 'run' || key === 'all' || key === 'first' || key === 'raw')
      ) {
        return async () => {
          throw new Error('Injected D1 execution failure');
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  stmtSql.set(proxy, sql);
  stmtTargets.set(proxy, stmt);
  return proxy;
}
function wrapDb(db) {
  if (dbProxies.has(db)) return dbProxies.get(db);
  const proxy = new Proxy(db, {
    get(target, key, receiver) {
      if (key === 'prepare') {
        return (sql) => {
          if (fault.d1) throw new Error('Injected D1 failure');
          return wrapStatement(target.prepare(sql), sql);
        };
      }
      if (key === 'batch') {
        return async (stmts) => {
          if (fault.d1) throw new Error('Injected D1 failure');
          if (fault.d1Exec) {
            throw new Error('Injected D1 execution failure');
          }
          if (
            fault.d1Auth &&
            stmts.some((stmt) => shouldFailExec(stmtSql.get(stmt)))
          ) {
            throw new Error('Injected D1 execution failure');
          }
          const real = stmts.map((stmt) => stmtTargets.get(stmt) ?? stmt);
          return target.batch(real);
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  dbProxies.set(db, proxy);
  return proxy;
}
function wrapBucket(bucket) {
  if (bucketProxies.has(bucket)) return bucketProxies.get(bucket);
  const proxy = new Proxy(bucket, {
    get(target, key, receiver) {
      if (fault.r2Put && key === 'put') {
        const put = target.put.bind(target);
        return async (putKey, ...rest) => {
          if (String(putKey).startsWith('communities/1/media/')) {
            throw new Error('Injected R2 put failure');
          }
          return put(putKey, ...rest);
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  bucketProxies.set(bucket, proxy);
  return proxy;
}
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/__fault__') {
      fault.d1 = url.searchParams.get('d1') === '1';
      fault.d1Exec = url.searchParams.get('d1Exec') === '1';
      fault.d1Auth = url.searchParams.get('d1Auth') === '1';
      fault.r2Put = url.searchParams.get('r2Put') === '1';
      return new Response('ok');
    }
    return worker.fetch(request, {
      ...env,
      DB: wrapDb(env.DB),
      MEDIA: wrapBucket(env.MEDIA),
    });
  },
};
`;

// The raw-upload path always sends a SHA-256, so it takes the verified
// single-put branch and never writes a multipart journal. This gateway
// drives the real R2 storage adapter's multipart branch directly (the same
// pattern as worker-erasure.test.ts) so journal creation and cleanup are
// proven non-vacuously: it reports the journal count observed from inside
// the failing `uploadPart`, before the adapter's abort/cleanup runs, records
// successful `abort()` calls for the captured uploadId, and probes the
// uploadId afterwards — an aborted upload refuses a resumed `uploadPart`,
// so deleting the journal without aborting would still be caught.
const MULTIPART_GATEWAY = `
import { createR2Storage } from './src/worker.js';
function wrapBucket(bucket, state) {
  return new Proxy(bucket, {
    get(target, key, receiver) {
      if (key === 'createMultipartUpload') {
        return async (...args) => {
          const upload = await target.createMultipartUpload(...args);
          state.uploadId = upload.uploadId;
          const uploadId = upload.uploadId;
          return new Proxy(upload, {
            get(uTarget, uKey) {
              if (uKey === 'abort') {
                return async (...abortArgs) => {
                  const result = await uTarget.abort(...abortArgs);
                  state.abortedUploadIds.push(uploadId);
                  return result;
                };
              }
              if (uKey === 'uploadPart' && state.faultPart) {
                return async () => {
                  const journal = await target.list({
                    prefix: 'communities/1/.multipart/',
                  });
                  state.journalsDuringFailure = journal.objects.length;
                  throw new Error('Injected R2 uploadPart failure');
                };
              }
              const value = Reflect.get(uTarget, uKey, uTarget);
              return typeof value === 'function'
                ? value.bind(uTarget)
                : value;
            },
          });
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const state = {
      faultPart: url.searchParams.get('faultPart') === '1',
      journalsDuringFailure: 0,
      uploadId: null,
      abortedUploadIds: [],
    };
    const storage = createR2Storage(wrapBucket(env.MEDIA, state));
    const key = 'communities/1/media/multipart-fault-probe';
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    let outcome = 'published';
    let error = null;
    try {
      await storage.put(key, body);
    } catch (caught) {
      outcome = 'refused';
      error = String((caught && caught.message) || caught);
    }
    // Unfinished multipart uploads are invisible to listings, so listing
    // alone cannot prove the abort: resume the captured uploadId and check
    // a further part is refused (a still-live upload would accept it).
    let resumeAfterCleanup = 'not-attempted';
    if (state.uploadId) {
      try {
        const resumed = await env.MEDIA.resumeMultipartUpload(
          key,
          state.uploadId
        );
        await resumed.uploadPart(99, new Uint8Array([9]));
        resumeAfterCleanup = 'accepted';
      } catch {
        resumeAfterCleanup = 'refused';
      }
    }
    const journals = await env.MEDIA.list({
      prefix: 'communities/1/.multipart/',
    });
    const objects = await env.MEDIA.list({ prefix: 'communities/1/media/' });
    let storedBytes = null;
    if (objects.objects.length > 0) {
      const object = await env.MEDIA.get(key);
      storedBytes = object
        ? Array.from(new Uint8Array(await object.arrayBuffer()))
        : null;
    }
    return Response.json({
      outcome,
      error,
      journalsDuringFailure: state.journalsDuringFailure,
      journalsAfter: journals.objects.length,
      objectsAfter: objects.objects.length,
      storedBytes,
      uploadIdCaptured: Boolean(state.uploadId),
      successfulAbortsForUploadId: state.abortedUploadIds.filter(
        (id) => id === state.uploadId
      ).length,
      resumeAfterCleanup,
    });
  },
};
`;

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

async function startSeededWorker(
  setup?: (mf: Miniflare) => void | Promise<void>
) {
  const authSecret = randomBytes(24).toString('hex');
  const mf = startWorkerRuntime(await bundleWorkerModule(GATEWAY), {
    ENVIRONMENT: 'test',
    AUTH_SERVER_SECRET: authSecret,
  });
  // Dispose the runtime on any setup failure: callers never receive `mf`
  // when a step above throws, so their `finally` blocks cannot clean it up.
  try {
    const db = await mf.getD1Database('DB');
    const bucket = await mf.getR2Bucket('MEDIA');
    await applyD1Migrations(db);
    const token = 'a'.repeat(64);
    const digest = createHash('sha256').update(token).digest('hex');
    const salt = randomBytes(16).toString('base64');
    const params = JSON.stringify({
      memoryKiB: 19 * 1024,
      iterations: 2,
      parallelism: 1,
    });
    const verifier = createHash('sha256')
      .update('fault-injection-editor-key')
      .digest('hex');
    await db.batch([
      db.prepare(
        "INSERT INTO communities(id,name,slug,created_at,updated_at) VALUES(1,'Own','own',0,0)"
      ),
      db
        .prepare(
          "INSERT INTO users(id,email,password_hash,first_name,last_name,role,community_id,created_at,updated_at,password_algorithm,password_salt,password_params,password_verifier) VALUES(1,'editor@example.org','source-hash','Test','Editor','editor',1,0,0,?,?,?,?)"
        )
        .bind('client-argon2id+sha256', salt, params, verifier),
      db
        .prepare(
          'INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES(?,?,1,?)'
        )
        .bind('fault-session', digest, Date.now() + 10 * 60_000),
    ]);
    await setup?.(mf);
    const cookie = `ts_session=${token}`;
    const setFault = async (next: {
      d1?: boolean;
      d1Exec?: boolean;
      d1Auth?: boolean;
      r2Put?: boolean;
    }) => {
      const params = new URLSearchParams({
        d1: next.d1 ? '1' : '0',
        d1Exec: next.d1Exec ? '1' : '0',
        d1Auth: next.d1Auth ? '1' : '0',
        r2Put: next.r2Put ? '1' : '0',
      });
      const response = await mf.dispatchFetch(
        `https://worker.test/__fault__?${params.toString()}`
      );
      expect(response.status).toBe(200);
    };
    const request = (
      path: string,
      init: {
        method?: string;
        headers?: Record<string, string>;
        body?: BodyInit;
      } = {}
    ) =>
      mf.dispatchFetch(`https://worker.test${path}`, {
        method: init.method ?? 'GET',
        headers: { Cookie: cookie, ...init.headers },
        body: init.body,
      });
    return { mf, db, bucket, setFault, request };
  } catch (error) {
    // A disposal failure must not mask the setup failure already in hand.
    await mf.dispose().catch(() => undefined);
    throw error;
  }
}

it('fails closed with a content-free 503 on protected routes while D1 throws, then recovers (#149)', async () => {
  const fx = await startSeededWorker();
  try {
    const createStory = () =>
      fx.request('/v2/stories', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://worker.test',
        },
        body: JSON.stringify({
          title: 'Must not be written during the outage',
          description: '<p>Fault-injected story</p>',
          visibility: 'public',
          topic: 'Outage',
        }),
      });
    const storyCount = async () => {
      const row = await fx.db
        .prepare('SELECT COUNT(*) AS n FROM stories')
        .first<{ n: number }>();
      return Number(row?.n);
    };

    expect((await fx.request('/v2/auth/me')).status).toBe(200);
    expect((await fx.request('/ready')).status).toBe(200);
    // Pre-auth public control: passes the sovereignty guard, never touches
    // the session table. The auth-isolated phase below relies on it.
    expect((await fx.request('/v2/public/communities')).status).toBe(200);

    await fx.setFault({ d1: true });

    const me = await fx.request('/v2/auth/me');
    expect(me.status).toBe(503);
    expect(await me.json()).toEqual({ error: 'Service unavailable' });
    expect(me.headers.get('set-cookie')).toBeNull();

    const stories = await fx.request('/v2/stories');
    expect(stories.status).toBe(503);
    expect(await stories.json()).toEqual({ error: 'Service unavailable' });

    const created = await createStory();
    expect(created.status).toBe(503);
    expect(await created.json()).toEqual({ error: 'Service unavailable' });

    // Readiness reflects the dead dependency; liveness does not.
    expect((await fx.request('/ready')).status).toBe(503);
    expect((await fx.request('/health')).status).toBe(200);

    expect(await storyCount()).toBe(0);

    await fx.setFault({});

    const recovered = await fx.request('/v2/auth/me');
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      user: { id: 1, role: 'editor' },
    });
    expect((await fx.request('/ready')).status).toBe(200);
    expect((await fx.request('/v2/stories')).status).toBe(200);
    // Write recovery: the identical POST that failed closed now lands.
    expect((await createStory()).status).toBe(201);
    expect(await storyCount()).toBe(1);

    // A real outage may surface asynchronously at execution, not at prepare.
    await fx.setFault({ d1Exec: true });

    const execMe = await fx.request('/v2/auth/me');
    expect(execMe.status).toBe(503);
    expect(await execMe.json()).toEqual({ error: 'Service unavailable' });
    expect(execMe.headers.get('set-cookie')).toBeNull();

    const execCreated = await createStory();
    expect(execCreated.status).toBe(503);
    expect(await execCreated.json()).toEqual({
      error: 'Service unavailable',
    });
    expect((await fx.request('/ready')).status).toBe(503);
    expect((await fx.request('/health')).status).toBe(200);
    expect(await storyCount()).toBe(1);

    await fx.setFault({});
    expect((await fx.request('/v2/auth/me')).status).toBe(200);

    // Isolate the auth gate: only session-table statements fail, so the
    // sovereignty guard and pre-auth public route still pass while every
    // protected route fails closed at the session read.
    await fx.setFault({ d1Auth: true });

    expect((await fx.request('/v2/public/communities')).status).toBe(200);
    const authMe = await fx.request('/v2/auth/me');
    expect(authMe.status).toBe(503);
    expect(await authMe.json()).toEqual({ error: 'Service unavailable' });
    expect(authMe.headers.get('set-cookie')).toBeNull();
    const authStories = await fx.request('/v2/stories');
    expect(authStories.status).toBe(503);
    expect(await authStories.json()).toEqual({
      error: 'Service unavailable',
    });
    expect(await storyCount()).toBe(1);

    await fx.setFault({});
    expect((await fx.request('/v2/auth/me')).status).toBe(200);
    expect((await fx.request('/ready')).status).toBe(200);
  } finally {
    await fx.mf.dispose();
  }
}, 90000);

it('leaves no File row, object or journal when the R2 put fails during upload, then recovers (#149)', async () => {
  const fx = await startSeededWorker();
  try {
    const sha256 = createHash('sha256').update(PNG_BYTES).digest('hex');
    const upload = () =>
      fx.request('/v2/media?filename=fault.png', {
        method: 'POST',
        headers: {
          Origin: 'https://worker.test',
          'Content-Type': 'image/png',
          'Content-Length': String(PNG_BYTES.byteLength),
          'x-content-sha256': sha256,
        },
        body: PNG_BYTES,
      });

    await fx.setFault({ r2Put: true });

    const failed = await upload();
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'Internal server error' });

    const files = await fx.db
      .prepare('SELECT COUNT(*) AS n FROM files')
      .first<{ n: number }>();
    expect(Number(files?.n)).toBe(0);
    expect(
      (await fx.bucket.list({ prefix: 'communities/1/media/' })).objects
    ).toEqual([]);
    expect(
      (await fx.bucket.list({ prefix: 'communities/1/.multipart/' })).objects
    ).toEqual([]);

    await fx.setFault({});

    const uploaded = await upload();
    expect(uploaded.status).toBe(201);
    const body = (await uploaded.json()) as { data: { id: string } };
    const row = await fx.db
      .prepare('SELECT storage_key FROM files WHERE id = ?')
      .bind(body.data.id)
      .first<{ storage_key: string }>();
    expect(row?.storage_key).toBe(`communities/1/media/${body.data.id}`);
    const stored = await fx.bucket.get(row!.storage_key);
    expect(stored).not.toBeNull();
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(PNG_BYTES);

    const downloaded = await fx.request(`/v2/media/${body.data.id}`);
    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(PNG_BYTES);
  } finally {
    await fx.mf.dispose();
  }
}, 60000);

it('aborts the multipart upload and deletes its journal when an R2 part fails, then publishes after recovery (#149)', async () => {
  const mf = startWorkerRuntime(await bundleWorkerModule(MULTIPART_GATEWAY), {
    ENVIRONMENT: 'test',
  });
  try {
    const probe = async (faultPart: boolean) =>
      (
        await mf.dispatchFetch(
          `https://worker.test/multipart?faultPart=${faultPart ? 1 : 0}`
        )
      ).json();

    // journalsDuringFailure=1 proves the journal existed when the part
    // failed. journalsAfter=0 alone would also pass if cleanup deleted the
    // journal without aborting (unfinished uploads never list), so the
    // exactly-one successful abort for the captured uploadId and the
    // refused resumed uploadPart prove the upload itself is gone.
    expect(await probe(true)).toEqual({
      outcome: 'refused',
      error: 'Injected R2 uploadPart failure',
      journalsDuringFailure: 1,
      journalsAfter: 0,
      objectsAfter: 0,
      storedBytes: null,
      uploadIdCaptured: true,
      successfulAbortsForUploadId: 1,
      resumeAfterCleanup: 'refused',
    });

    expect(await probe(false)).toEqual({
      outcome: 'published',
      error: null,
      journalsDuringFailure: 0,
      journalsAfter: 0,
      objectsAfter: 1,
      storedBytes: [1, 2, 3, 4, 5],
      uploadIdCaptured: true,
      successfulAbortsForUploadId: 0,
      resumeAfterCleanup: 'refused',
    });

    const bucket = await mf.getR2Bucket('MEDIA');
    expect(
      (await bucket.list({ prefix: 'communities/1/.multipart/' })).objects
    ).toEqual([]);
  } finally {
    await mf.dispose();
  }
}, 60000);

it('disposes the worker runtime when a setup step fails (#149)', async () => {
  let runtime: Miniflare | undefined;
  await expect(
    startSeededWorker((mf) => {
      runtime = mf;
      throw new Error('forced setup failure');
    })
  ).rejects.toThrow('forced setup failure');
  expect(runtime).toBeDefined();
  await expect(
    runtime!.dispatchFetch('https://worker.test/health')
  ).rejects.toThrow(/disposed/);
}, 60000);
