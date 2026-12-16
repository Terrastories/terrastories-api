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
 *   up (liveness is not a dependency), `/ready` does not.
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
const fault = { d1: false, r2Put: false };
const dbProxies = new WeakMap();
const bucketProxies = new WeakMap();
function wrapDb(db) {
  if (dbProxies.has(db)) return dbProxies.get(db);
  const proxy = new Proxy(db, {
    get(target, key, receiver) {
      if (fault.d1 && (key === 'prepare' || key === 'batch')) {
        return () => {
          throw new Error('Injected D1 failure');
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
    const setFault = async (next: { d1?: boolean; r2Put?: boolean }) => {
      const response = await mf.dispatchFetch(
        `https://worker.test/__fault__?d1=${next.d1 ? 1 : 0}&r2Put=${
          next.r2Put ? 1 : 0
        }`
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
    expect((await fx.request('/v2/auth/me')).status).toBe(200);
    expect((await fx.request('/ready')).status).toBe(200);

    await fx.setFault({ d1: true });

    const me = await fx.request('/v2/auth/me');
    expect(me.status).toBe(503);
    expect(await me.json()).toEqual({ error: 'Service unavailable' });
    expect(me.headers.get('set-cookie')).toBeNull();

    const stories = await fx.request('/v2/stories');
    expect(stories.status).toBe(503);
    expect(await stories.json()).toEqual({ error: 'Service unavailable' });

    const created = await fx.request('/v2/stories', {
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
    expect(created.status).toBe(503);
    expect(await created.json()).toEqual({ error: 'Service unavailable' });

    // Readiness reflects the dead dependency; liveness does not.
    expect((await fx.request('/ready')).status).toBe(503);
    expect((await fx.request('/health')).status).toBe(200);

    const count = await fx.db
      .prepare('SELECT COUNT(*) AS n FROM stories')
      .first<{ n: number }>();
    expect(Number(count?.n)).toBe(0);

    await fx.setFault({});

    const recovered = await fx.request('/v2/auth/me');
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      user: { id: 1, role: 'editor' },
    });
    expect((await fx.request('/ready')).status).toBe(200);
    expect((await fx.request('/v2/stories')).status).toBe(200);
  } finally {
    await fx.mf.dispose();
  }
}, 60000);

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
