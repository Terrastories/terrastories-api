/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from 'node:assert/strict';
import { and, asc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { hash } from 'bcrypt';
import { serve } from '@hono/node-server';
import { once } from 'node:events';
import type { Database } from '../src/db/index.js';
import { dialectOf, tablesFor } from '../src/db/dialect.js';
import {
  communityMediaPg,
  communityMediaSqlite,
  sessionsPg,
  sessionsSqlite,
} from '../src/db/schema/sessions.js';
import { HonoFoundationRepository } from '../src/repositories/hono-foundation.repository.js';
import { HonoAuthRepository } from '../src/repositories/hono-auth.repository.js';
import { CommunityExportRepository } from '../src/repositories/community-export.repository.js';
import { CommunityExportService } from '../src/services/community-export.service.js';
import { createHash } from 'node:crypto';
import {
  StorageChecksumMismatchError,
  type FoundationStorage,
} from '../src/services/hono-foundation.service.js';
import { EXPORT_GENERATION_STALE_MS } from '../src/shared/export-policy.js';
import { MediaCleanupCoordinator } from '../src/services/media-cleanup.service.js';
import { createHonoApp } from '../src/hono-app.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS_JSON,
  ADMIN_ISSUED_CODE_TTL_MS,
  AUTH_THROTTLE_MAX_FAILURES,
  authThrottleBackoffMs,
} from '../src/shared/auth-policy.js';
import { sha256Hex, toBase64Url, toHex } from '../src/shared/auth-crypto.js';
import { normalizeSearchText } from '../src/shared/utils/search-normalize.js';
import {
  sessionLifetime,
  sessionRenewalInterval,
} from '../src/shared/session-policy.js';
import { validateContentFreeAuditEntry } from '../src/shared/utils/audit-entry.js';
const status = async (
  response: Promise<Response>,
  expected: number,
  message?: string
) => assert.equal((await response).status, expected, message);
type App = ReturnType<typeof createHonoApp>;
const send = (app: App, path: string, init?: RequestInit) =>
  Promise.resolve(app.request(new Request('http://localhost' + path, init)));
const failsClosed = async (response: Promise<Response>, detail: string) => {
  const result = await response;
  assert.equal(result.status, 503);
  assert.ok(!(await result.text()).includes(detail));
};
/** Fail fast instead of hanging a CI gate forever if the app stalls. */
const withDeadline = <T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} exceeded ${ms}ms deadline`)),
      ms
    );
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
export async function runHonoFoundationContract(
  database: Database
): Promise<void> {
  const db = database as any;
  const tables = tablesFor(database);
  const media =
    dialectOf(database) === 'postgresql'
      ? communityMediaPg
      : communityMediaSqlite;
  const sessions =
    dialectOf(database) === 'postgresql' ? sessionsPg : sessionsSqlite;
  /**
   * Poll until at least `expected` backends are blocked behind this
   * transaction's open lock, then return the observed count (or that count at
   * the deadline). Deterministic: a backend blocked behind the uncommitted
   * change is what lets the racing write lose the authority gate against the
   * *committed* row, rather than fail for an unrelated reason.
   */
  /** Settle a promise so an unobserved rejection never crashes the process. */
  const ignore = (): void => undefined;
  const waitForBlocked = async (
    tx: any,
    expected: number,
    deadline: number
  ): Promise<number> => {
    for (;;) {
      const blocked = await tx.execute(
        sql`with recursive blocked(pid) as (
          select pid from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))
          union
          select activity.pid from pg_stat_activity activity
          join blocked on blocked.pid = any(pg_blocking_pids(activity.pid))
        ) select pid from blocked`
      );
      const rows = Array.isArray(blocked)
        ? blocked
        : ((blocked as { rows?: unknown[] }).rows ?? []);
      if (rows.length >= expected) return rows.length;
      if (Date.now() >= deadline) return rows.length;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const tag = crypto.randomUUID();
  const slugA = `hono-${tag}-a`;
  const slugB = `hono-${tag}-b`;
  const password = 'Foundation-password-42!';
  // The legacy `password_hash` stays the Rails-era anchor the session write
  // re-reads; client-stretched auth verifies against the seeded verifier
  // instead (SPEC-V2 §7). Seed both so every seeded account can log in.
  const passwordHash = (await hash(password, 4)).replace('$2b$', '$2a$');
  const stretchedKey = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const wrongKey = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const wrappedKey = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const makeDerivedKey = () =>
    toHex(crypto.getRandomValues(new Uint8Array(32)));
  const stretchedVerifier = await sha256Hex(stretchedKey);
  const stretchedSalt = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16))
  ).toString('base64');
  const serverSecret = toHex(crypto.getRandomValues(new Uint8Array(24)));
  const communityIds: number[] = [];
  const userIds: number[] = [];
  const fileIds: string[] = [];
  let instant = new Date('2026-11-11T12:00:00Z');
  let reads = 0;
  const repository = new HonoFoundationRepository(database);
  // Content-free record of every storage delete the media cleanup performs, so
  // the inline-delete race below can assert that live bytes survive.
  const deletedStorageKeys: string[] = [];
  const options = {
    repository,
    secureCookies: false,
    // The contract presents `x-forwarded-for` to isolate per-IP buckets.
    trustProxy: true,
    serverSecret,
    now: () => instant,
    storage: {
      read: async (_key: string) => {
        reads++;
        const body = new Uint8Array([1, 2, 3]);
        return { body, size: body.byteLength };
      },
      delete: async (key: string) => {
        deletedStorageKeys.push(key);
      },
    },
  };
  const app = createHonoApp(options);
  type Transport = (req: Request) => Promise<Response>;
  const transport: Transport = async (req) => app.request(req);
  const get = (path: string, cookie = '') =>
    send(app, path, { headers: { cookie } });
  const postRaw = (target: typeof app, body: string, headers = {}) =>
    send(target, '/v2/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
  const postLogin = (target: typeof app, body: unknown, headers = {}) =>
    postRaw(target, JSON.stringify(body), headers);
  const me = (cookie?: string) => get('/v2/auth/me', cookie);
  const readMedia = (cookie?: string, id = fileIds[0]) =>
    get('/v2/media/' + id, cookie);
  const action = (name: string, cookie: string) =>
    send(app, '/v2/auth/' + name, { method: 'POST', headers: { cookie } });
  const updateFile = (values: Record<string, unknown>) =>
    db.update(tables.files).set(values).where(eq(tables.files.id, fileIds[0]));
  const bind = (communityId: number) =>
    db.update(media).set({ communityId }).where(eq(media.fileId, fileIds[0]));
  const login = async (
    identifier: string,
    communitySlug?: string,
    previous?: string
  ) => {
    // Successful logins use their own trusted-proxy address so the deliberate
    // failure cases (which share the `unknown` bucket) cannot throttle them.
    const response = await postLogin(
      app,
      {
        identifier,
        derivedKey: stretchedKey,
        ...(communitySlug === undefined ? {} : { communitySlug }),
      },
      {
        'x-forwarded-for': '198.51.100.200',
        ...(previous ? { cookie: previous } : {}),
      }
    );
    const body = await response.text();
    assert.equal(response.status, 200, `login failed: ${body}`);
    const header = response.headers.get('set-cookie');
    assert.ok(header?.includes('HttpOnly'));
    assert.ok(header?.includes('SameSite=Strict'));
    const cookie = header!.split(';')[0];
    assert.ok(cookie.startsWith('ts_session='));
    assert.ok(
      !body.includes(passwordHash) && !body.includes(password),
      'credentials must not enter response'
    );
    return cookie;
  };
  const updateUser = async (id: number, values: Record<string, unknown>) =>
    db.update(tables.users).set(values).where(eq(tables.users.id, id));
  const updateCommunity = async (id: number, values: Record<string, unknown>) =>
    db
      .update(tables.communities)
      .set(values)
      .where(eq(tables.communities.id, id));
  try {
    for (const suffix of ['a', 'b']) {
      const [row] = await db
        .insert(tables.communities)
        .values({ name: `Hono ${suffix}`, slug: `hono-${tag}-${suffix}` })
        .returning();
      communityIds.push(row.id);
    }
    const [communityA, communityB] = communityIds;
    const viewerEmail = `viewer-${tag}@example.test`;
    const credentials = { identifier: viewerEmail, derivedKey: stretchedKey };
    const adminEmail = `admin-${tag}@example.test`;
    const editorEmail = `editor-${tag}@example.test`;
    const systemEmail = `system-${tag}@example.test`;
    const duplicateEmail = `duplicate-${tag}@example.test`;
    const userDefaults = {
      passwordHash,
      passwordAlgorithm: ARGON2ID_ALGORITHM,
      passwordSalt: stretchedSalt,
      passwordParams: ARGON2ID_PARAMS_JSON,
      passwordVerifier: stretchedVerifier,
      firstName: 'Hono',
      lastName: 'Contract',
    };
    for (const [email, role, communityId] of [
      [viewerEmail, 'viewer', communityA],
      [adminEmail, 'admin', communityA],
      [editorEmail, 'editor', communityA],
      [systemEmail, 'super_admin', communityA],
      [duplicateEmail, 'viewer', communityA],
      [duplicateEmail, 'viewer', communityB],
    ] as const) {
      const [row] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email,
          role,
          communityId,
        })
        .returning();
      userIds.push(row.id);
    }
    const viewerId = userIds[0];
    // A dedicated account for the throttle-backoff case (finding 3), so the
    // failures never block an account another case logs in with.
    const backoffEmail = `backoff-${tag}@example.test`;
    const [backoffUser] = await db
      .insert(tables.users)
      .values({
        ...userDefaults,
        email: backoffEmail,
        role: 'viewer',
        communityId: communityA,
      })
      .returning();
    userIds.push(backoffUser.id);
    for (const communityId of [communityA, communityB, communityA]) {
      const id = crypto.randomUUID();
      await db.insert(tables.files).values({
        id,
        filename: 'branding.png',
        originalName: 'branding.png',
        path: `communities/${communityId}/${id}`,
        url: 'https://ignored.invalid/legacy',
        mimeType: 'image/png',
        size: 3,
        communityId,
        uploadedBy: viewerId,
        createdAt: instant,
        updatedAt: instant,
      });
      fileIds.push(id);
    }
    await db.insert(media).values([
      { fileId: fileIds[0], communityId: communityA, kind: 'branding' },
      { fileId: fileIds[1], communityId: communityB, kind: 'branding' },
    ]);
    await status(get('/health'), 200);
    await status(get('/ready'), 200);
    const apiOrigin = 'https://api.example.test';
    const clientOrigin = 'https://client.example.test';
    const foreignOrigin = 'https://foreign.invalid';
    const browserApp = createHonoApp({
      ...options,
      publicOrigin: apiOrigin,
      corsOrigins: [clientOrigin],
    });
    for (const [origin, expected] of [
      [apiOrigin, 400],
      [foreignOrigin, 403],
    ]) {
      const browserResponse = await postLogin(
        browserApp,
        {},
        { Origin: String(origin) }
      );
      assert.equal(browserResponse.status, expected, 'HTTPS proxy origin');
    }
    for (const origin of [clientOrigin, foreignOrigin]) {
      const preflight = await send(browserApp, '/v2/auth/login', {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type',
        },
      });
      assert.equal(preflight.status, 204);
      const allowedOrigin = preflight.headers.get(
        'access-control-allow-origin'
      );
      assert.equal(allowedOrigin, origin === clientOrigin ? origin : null);
      assert.ok(preflight.headers.get('vary')?.includes('Origin'));
      assert.notEqual(allowedOrigin, '*');
    }
    // Keep native Request identity: node-server's global override makes native
    // Request.clone() fail Hono's instanceof Request transport dispatch.
    const server = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
      overrideGlobalObjects: false,
    });
    try {
      if (!server.listening) await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      await status(fetch(`http://127.0.0.1:${address.port}/health`), 200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
    await status(postLogin(app, credentials, { Origin: foreignOrigin }), 403);
    await status(me(), 401);
    for (const payload of [
      { identifier: viewerEmail, derivedKey: wrongKey },
      { identifier: `missing-${tag}@example.test`, derivedKey: stretchedKey },
      { identifier: duplicateEmail, derivedKey: stretchedKey },
      {
        identifier: viewerEmail,
        derivedKey: stretchedKey,
        communitySlug: slugB,
      },
      {
        identifier: viewerEmail,
        derivedKey: stretchedKey,
        communitySlug: 'no-such-community',
      },
    ])
      await status(postLogin(app, payload), 401);
    for (const payload of [
      {},
      { identifier: viewerEmail },
      { identifier: viewerEmail, derivedKey: 1 },
      { identifier: 'x'.repeat(255), derivedKey: stretchedKey },
      { identifier: viewerEmail, derivedKey: 'g'.repeat(64) },
      { identifier: viewerEmail, derivedKey: 'a'.repeat(63) },
      {
        identifier: viewerEmail,
        derivedKey: stretchedKey,
        communitySlug: 'slug'.repeat(80),
      },
      {
        identifier: viewerEmail,
        derivedKey: stretchedKey,
        upgrade: { algorithm: ARGON2ID_ALGORITHM },
      },
    ]) {
      await status(postLogin(app, payload), 400);
    }
    await status(postRaw(app, '{'), 400);
    await login(duplicateEmail, slugA);
    const attackerCookie = `ts_session=${'a'.repeat(64)}`;
    const cookie = await login(viewerEmail, undefined, attackerCookie);
    assert.notEqual(cookie, attackerCookie, 'fixation rejected');
    await status(me(attackerCookie), 401);
    await status(me(cookie), 200);
    const restarted = createHonoApp({
      ...options,
      repository: new HonoFoundationRepository(database),
    });
    await status(
      send(restarted, '/v2/auth/me', { headers: { cookie } }),
      200,
      'durable session survives app reconstruction'
    );
    const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('a') ? 'b' : 'a'}`;
    await status(me(tampered), 401);
    const replacement = await login(viewerEmail, undefined, cookie);
    assert.notEqual(replacement, cookie, 'login rotates opaque identifier');
    await status(me(cookie), 401, 'rotated token is revoked');
    const own = await readMedia(replacement);
    assert.equal(own.status, 200);
    assert.deepEqual(
      new Uint8Array(await own.arrayBuffer()),
      new Uint8Array([1, 2, 3])
    );
    assert.equal(own.headers.get('cache-control'), 'no-store');
    const adminCookie = await login(adminEmail);
    await status(readMedia(adminCookie), 200);
    const crossSiteLogout = await transport(
      new Request('http://localhost/v2/auth/logout', {
        method: 'POST',
        headers: { cookie: replacement, 'Sec-Fetch-Site': 'cross-site' },
      })
    );
    assert.equal(crossSiteLogout.status, 403);
    await status(me(replacement), 200);
    const mediaRequest = new Request(
      `http://localhost/v2/media/${fileIds[0]}`,
      { headers: { cookie: replacement } }
    );
    const storageOutage = async () => {
      throw new Error('private detail');
    };
    for (const read of [async () => null, storageOutage]) {
      const variant = createHonoApp({ ...options, storage: { read } });
      const response = await variant.request(mediaRequest.clone());
      assert.equal(response.status, read === storageOutage ? 503 : 404);
      assert.ok(!(await response.text()).includes('private detail'));
    }
    await updateFile({ path: `communities/${communityA}/../secret` });
    const beforeTraversal = reads;
    await status(readMedia(replacement), 404);
    assert.equal(reads, beforeTraversal, 'traversal precedes read');
    await updateFile({ path: `communities/${communityA}/${fileIds[0]}` });
    const systemCookie = await login(systemEmail);
    const beforeDenied = reads;
    for (const [id, token] of [
      [fileIds[1], replacement],
      [fileIds[2], replacement],
      [fileIds[0], systemCookie],
      [fileIds[0], undefined],
    ]) {
      const response = await readMedia(token, id);
      assert.ok([401, 404].includes(response.status));
      assert.ok(!(await response.text()).includes('ignored.invalid'));
    }
    assert.equal(
      reads,
      beforeDenied,
      'forbidden requests never touch stored bytes'
    );
    // #192 slice 2: files.cultural_restrictions is JSON-mode on both
    // dialects, so the empty object needs no dialect-specific spelling.
    await updateFile({ culturalRestrictions: {} });
    await status(readMedia(replacement), 404);
    await updateFile({ culturalRestrictions: sql`NULL` });
    // #186: the composite (community_id, file_id) tenant FK makes a cross-tenant
    // media binding structurally impossible — the database itself must reject
    // the corrupt binding, and the still-valid same-community binding keeps
    // serving. (The repository-level `files.community_id = media.community_id`
    // guard remains as defense in depth for any pre-migration legacy rows.)
    await assert.rejects(
      bind(communityB),
      undefined,
      'the composite tenant FK must reject a cross-community community_media binding'
    );
    await status(readMedia(replacement), 200);
    await bind(communityA);
    await status(action('logout', replacement), 204);
    await status(me(replacement), 401);
    const first = await login(viewerEmail);
    const second = await login(viewerEmail);
    await status(action('revoke', second), 204);
    for (const token of [first, second]) await status(me(token), 401);
    for (const [change, restore] of [
      [{ isActive: false }, { isActive: true }],
      [{ role: 'admin' }, { role: 'viewer' }],
      [{ communityId: communityB }, { communityId: communityA }],
      [{ passwordHash: 'tampered' }, { passwordHash }],
    ]) {
      const active = await login(viewerEmail);
      await updateUser(viewerId, change);
      if ('isActive' in change) await status(postLogin(app, credentials), 401);
      await status(me(active), 401);
      await updateUser(viewerId, restore);
      await status(me(active), 401, 'restored account cannot revive token');
    }
    const disabledCookie = await login(viewerEmail);
    await updateCommunity(communityA, { isActive: false });
    await status(me(disabledCookie), 401);
    await updateCommunity(communityA, { isActive: true });
    await status(me(disabledCookie), 401, 'reactivation cannot revive token');
    const expired = await login(viewerEmail);
    const expiry = async (): Promise<number> =>
      (
        await db
          .select({ value: sessions.expiresAt })
          .from(sessions)
          .where(eq(sessions.userId, viewerId))
      )[0].value;
    const firstExpiry = await expiry();
    instant = new Date(instant.getTime() + sessionRenewalInterval - 1);
    await status(me(expired), 200);
    assert.equal(await expiry(), firstExpiry, 'no renewal before 15 minutes');
    instant = new Date(instant.getTime() + 1);
    await status(me(expired), 200);
    const renewedExpiry = await expiry();
    assert.equal(renewedExpiry, instant.getTime() + sessionLifetime);
    instant = new Date(instant.getTime() + 1);
    await status(me(expired), 200);
    assert.equal(await expiry(), renewedExpiry, 'renewals are bounded');
    instant = new Date(firstExpiry);
    const activeAfterInitialExpiry = await me(expired);
    assert.equal(activeAfterInitialExpiry.status, 200, 'active session slides');
    const renewedCookie = activeAfterInitialExpiry.headers.get('set-cookie');
    assert.ok(renewedCookie?.includes('Max-Age=43200'));
    instant = new Date(await expiry());
    await status(me(expired), 401, 'exact 12-hour idle boundary');
    // #188 round 3: the same-user rotation lookup only reuses an unexpired
    // row. Presenting the now-expired cookie must allocate a fresh row and
    // leave the expired row unrotated rather than resurrecting it by id.
    const staleRows = await db
      .select({ id: sessions.id, tokenHash: sessions.tokenHash })
      .from(sessions)
      .where(eq(sessions.userId, viewerId));
    assert.equal(staleRows.length, 1, 'one row before expired-rotation login');
    const afterBoundary = await login(viewerEmail, undefined, expired);
    const postRotation = await db
      .select({ id: sessions.id, tokenHash: sessions.tokenHash })
      .from(sessions)
      .where(eq(sessions.userId, viewerId));
    assert.equal(
      postRotation.length,
      2,
      'expired presented cookie forces a fresh session row'
    );
    const staleRow = postRotation.find((row) => row.id === staleRows[0].id);
    assert.ok(staleRow, 'expired row is neither deleted nor rotated by id');
    assert.equal(
      staleRow.tokenHash,
      staleRows[0].tokenHash,
      'expired row keeps its old digest'
    );
    await status(me(expired), 401, 'expired cookie stays revoked');
    await status(me(afterBoundary), 200);
    await updateUser(viewerId, { passwordVerifier: 'malformed' });
    await status(
      postLogin(app, {
        identifier: viewerEmail,
        derivedKey: stretchedKey,
      }),
      401
    );
    await updateUser(viewerId, { passwordVerifier: stretchedVerifier });
    // #137: the client-stretched verifier — not the legacy password_hash —
    // is the authentication factor. A tampered/malformed stored verifier
    // fails closed with the uniform 401 (SPEC-V2 §7 "Verifier registry").
    const currentCookie = await login(viewerEmail);
    for (const dependency of ['readiness', 'sessionContext'] as const) {
      const unavailable = new HonoFoundationRepository(database);
      unavailable[dependency] = storageOutage;
      const failing = createHonoApp({ ...options, repository: unavailable });
      const path = dependency === 'readiness' ? '/ready' : '/v2/auth/me';
      await failsClosed(
        send(failing, path, { headers: { cookie: currentCookie } }),
        'private detail'
      );
    }
    // (#137) The pre-slice barrier parked the login request inside the
    // credential check and reset the password mid-flight. Client-stretched
    // logins re-read authority in createSession's INSERT…SELECT (and the
    // wrapped-bcrypt upgrade in a password_hash-guarded UPDATE), so the
    // reset-wins property is pinned by the stale-anchor repository tests in
    // tests/hono/auth-login.test.ts and by the PostgreSQL concurrent-disable
    // case below — not by a black-box timing barrier.
    // #188 round 3: a cross-user login that fails the authority gate must
    // leave the presenting user's session intact — the revoking delete is
    // coupled to the verified session write and never runs when the login
    // itself loses the race. Deterministic form: the failing account is
    // deactivated before the attempt, so its login is rejected and the
    // presenting cookie still authenticates afterwards.
    const heldCookie = await login(viewerEmail);
    await updateUser(userIds[1], { isActive: false });
    await status(
      postLogin(
        app,
        { identifier: adminEmail, derivedKey: stretchedKey },
        { cookie: heldCookie }
      ),
      401,
      'authority-denied cross-user login must not authenticate'
    );
    await updateUser(userIds[1], { isActive: true });
    await status(
      me(heldCookie),
      200,
      'failed cross-user login keeps the presenting user session'
    );
    await status(action('logout', heldCookie), 204);
    // Fault-injection sessions are cleared before the shared-browser count,
    // mirroring the PostgreSQL lock-race block below.
    await db.delete(sessions).where(eq(sessions.userId, viewerId));
    // Shared-browser login (#188 review): user B signing in while user A's
    // valid cookie is present must get B's own fresh session row. A's
    // presented session is revoked, never rotated onto B's login.
    const sharedBrowserA = await login(viewerEmail);
    const viewerRows = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, viewerId));
    assert.equal(
      viewerRows.length,
      1,
      'viewer holds exactly one fresh session row'
    );
    const viewerRow = viewerRows[0];
    const takeover = await postLogin(
      app,
      { identifier: adminEmail, derivedKey: stretchedKey },
      { cookie: sharedBrowserA }
    );
    assert.equal(takeover.status, 200);
    assert.equal((await takeover.json()).user.email, adminEmail);
    const sharedBrowserB = takeover.headers.get('set-cookie')!.split(';')[0];
    assert.notEqual(sharedBrowserB, sharedBrowserA);
    await status(
      me(sharedBrowserA),
      401,
      'previous user cookie revoked on cross-user login'
    );
    const adminIdentity = await me(sharedBrowserB);
    assert.equal(adminIdentity.status, 200);
    assert.equal((await adminIdentity.json()).user.email, adminEmail);
    const rotatedRow = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, viewerRow.id));
    assert.equal(
      rotatedRow.length,
      0,
      'previous user session row is deleted, not rotated onto the new user'
    );
    await status(action('logout', sharedBrowserB), 204);

    // Slice 3b (#137): null-community super_admin, disabled-community admin/viewer,
    // legacy elder rejection, ambiguous-email ordering, revocation triggers, and
    // PostgreSQL concurrent community-disable locking on both SQLite and PostgreSQL.
    const [disabledCommunity] = await db
      .insert(tables.communities)
      .values({
        name: 'Hono disabled',
        slug: `hono-${tag}-disabled`,
        isActive: false,
      })
      .returning();
    communityIds.push(disabledCommunity.id);
    const disabledFileId = crypto.randomUUID();
    await db.insert(tables.files).values({
      id: disabledFileId,
      filename: 'disabled-branding.png',
      originalName: 'disabled-branding.png',
      path: `communities/${disabledCommunity.id}/${disabledFileId}`,
      url: 'https://ignored.invalid/disabled',
      mimeType: 'image/png',
      size: 3,
      communityId: disabledCommunity.id,
      uploadedBy: viewerId,
      createdAt: instant,
      updatedAt: instant,
    });
    fileIds.push(disabledFileId);
    await db.insert(media).values({
      fileId: disabledFileId,
      communityId: disabledCommunity.id,
      kind: 'branding',
    });

    const nullSuperEmail = `null-super-${tag}@example.test`;
    const disabledAdminEmail = `disabled-admin-${tag}@example.test`;
    const disabledViewerEmail = `disabled-viewer-${tag}@example.test`;
    const elderEmail = `elder-${tag}@example.test`;
    const slice3bUsers: Record<string, number> = {};
    for (const [email, username, displayName, role, communityId] of [
      [nullSuperEmail, `super_${tag}`, 'Null Super', 'super_admin', null],
      [
        disabledAdminEmail,
        `dadmin_${tag}`,
        'Disabled Admin',
        'admin',
        disabledCommunity.id,
      ],
      [disabledViewerEmail, null, null, 'viewer', disabledCommunity.id],
      [elderEmail, null, null, 'elder', communityA],
    ] as const) {
      const [row] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email,
          username,
          displayName,
          role,
          communityId,
        })
        .returning();
      userIds.push(row.id);
      slice3bUsers[email] = row.id;
    }
    const nullSuperId = slice3bUsers[nullSuperEmail];
    const adminId = userIds[1];

    const nullSuperCookie = await login(nullSuperEmail);
    const nullSuperMe = await me(nullSuperCookie);
    assert.equal(nullSuperMe.status, 200);
    const nullSuperBody = (await nullSuperMe.json()) as {
      user: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(nullSuperBody.user).sort(), [
      'communityId',
      'displayName',
      'email',
      'id',
      'recoveryCodesConfirmed',
      'role',
      'username',
    ]);
    assert.equal(nullSuperBody.user.recoveryCodesConfirmed, false);
    assert.equal(nullSuperBody.user.communityId, null);
    assert.equal(nullSuperBody.user.username, `super_${tag}`);
    assert.equal(nullSuperBody.user.displayName, 'Null Super');
    assert.equal(nullSuperBody.user.role, 'super_admin');
    await status(readMedia(nullSuperCookie, fileIds[0]), 404);
    const rotatedNullSuper = await login(
      nullSuperEmail,
      undefined,
      nullSuperCookie
    );
    await status(me(nullSuperCookie), 401);
    await status(me(rotatedNullSuper), 200);
    await status(action('logout', rotatedNullSuper), 204);

    // Role change and deactivation permanently revoke null-community super_admin sessions.
    for (const [change, restore] of [
      [{ role: 'admin' }, { role: 'super_admin' }],
      [{ isActive: false }, { isActive: true }],
    ]) {
      const superSessionCookie = await login(nullSuperEmail);
      await status(me(superSessionCookie), 200);
      await updateUser(nullSuperId, change);
      await status(me(superSessionCookie), 401);
      if ('isActive' in change) {
        await status(
          postLogin(app, {
            identifier: nullSuperEmail,
            derivedKey: stretchedKey,
          }),
          401
        );
      }
      await updateUser(nullSuperId, restore);
      await status(
        me(superSessionCookie),
        401,
        'restoring super_admin role/status must not revive revoked session'
      );
    }

    const disabledAdminCookie = await login(disabledAdminEmail);
    const disabledAdminMe = await me(disabledAdminCookie);
    assert.equal(disabledAdminMe.status, 200);
    assert.equal(
      (await disabledAdminMe.json()).user.communityId,
      disabledCommunity.id
    );
    await status(readMedia(disabledAdminCookie, disabledFileId), 404);
    await status(readMedia(disabledAdminCookie, fileIds[0]), 404);

    // Disabled-community admin session is revoked on community re-enable and
    // stays revoked on re-disable; an active-community admin's session is
    // revoked immediately when their community is disabled (before re-login).
    await updateCommunity(disabledCommunity.id, { isActive: true });
    await status(
      me(disabledAdminCookie),
      401,
      'disabled-admin session revoked on community re-enable'
    );
    const enabledAdminCookie = await login(disabledAdminEmail);
    await status(me(enabledAdminCookie), 200);
    await updateCommunity(disabledCommunity.id, { isActive: false });
    await status(
      me(disabledAdminCookie),
      401,
      're-disabling must not revive previously revoked disabled-admin session'
    );
    await status(
      me(enabledAdminCookie),
      401,
      'active-community admin session revoked on disable before re-login'
    );
    const reloginDisabledAdminCookie = await login(disabledAdminEmail);
    await status(me(reloginDisabledAdminCookie), 200);
    await status(action('logout', reloginDisabledAdminCookie), 204);

    const activeAdminCookie = await login(adminEmail);
    await status(me(activeAdminCookie), 200);
    await updateCommunity(communityA, { isActive: false });
    await status(
      me(activeAdminCookie),
      401,
      'active community admin cookie returns 401 after community disable'
    );
    const reauthedDisabledAdminCookie = await login(adminEmail);
    await status(me(reauthedDisabledAdminCookie), 200);
    await updateCommunity(communityA, { isActive: true });
    await status(me(activeAdminCookie), 401);
    await status(
      me(reauthedDisabledAdminCookie),
      401,
      'community re-enable revokes disabled-state admin session'
    );
    assert.ok(adminId > 0);

    await status(
      postLogin(app, {
        identifier: disabledViewerEmail,
        derivedKey: stretchedKey,
      }),
      401
    );
    await status(
      postLogin(app, { identifier: elderEmail, derivedKey: stretchedKey }),
      401
    );

    // Ambiguous email (SPEC-V2 §6.2): sharing an email with a disabled-community,
    // inactive, or legacy elder account must remain ambiguous (401 without
    // communityId) regardless of which row is inserted first.
    const ambiguousPairs: ReadonlyArray<
      readonly [string, ReadonlyArray<readonly [string, number, boolean]>]
    > = [
      [
        `ambig-active-first-disabled-${tag}@example.test`,
        [
          ['viewer', communityA, true],
          ['viewer', disabledCommunity.id, true],
        ],
      ],
      [
        `ambig-disabled-first-${tag}@example.test`,
        [
          ['viewer', disabledCommunity.id, true],
          ['viewer', communityA, true],
        ],
      ],
      [
        `ambig-active-first-inactive-${tag}@example.test`,
        [
          ['viewer', communityA, true],
          ['viewer', communityB, false],
        ],
      ],
      [
        `ambig-inactive-first-${tag}@example.test`,
        [
          ['viewer', communityB, false],
          ['viewer', communityA, true],
        ],
      ],
      [
        `ambig-active-first-elder-${tag}@example.test`,
        [
          ['viewer', communityA, true],
          ['elder', communityB, true],
        ],
      ],
      [
        `ambig-elder-first-${tag}@example.test`,
        [
          ['elder', communityB, true],
          ['viewer', communityA, true],
        ],
      ],
    ];
    for (const [sharedEmail, entries] of ambiguousPairs) {
      for (const [role, communityId, isActive] of entries) {
        const [row] = await db
          .insert(tables.users)
          .values({
            ...userDefaults,
            email: sharedEmail,
            role,
            communityId,
            isActive,
          })
          .returning();
        userIds.push(row.id);
      }
      const noLocator = await postLogin(app, {
        identifier: sharedEmail,
        derivedKey: stretchedKey,
      });
      assert.equal(
        noLocator.status,
        401,
        `ambiguous email ${sharedEmail} must return 401 without communityId`
      );
      assert.deepEqual(await noLocator.json(), {
        error: 'Invalid credentials',
      });
      const narrowedCookie = await login(sharedEmail, slugA);
      await status(me(narrowedCookie), 200);
      await status(action('logout', narrowedCookie), 204);
    }

    if (dialectOf(database) === 'postgresql') {
      // PostgreSQL lock race (#137): createSession must lock the communities row
      // (`INNER JOIN communities` + bare `FOR SHARE`) so a concurrent community
      // disable cannot leave a session that survives and revives on re-enable.
      await db.delete(sessions).where(eq(sessions.userId, viewerId));
      const preRaceCookie = await login(viewerEmail);
      let pendingRaceLogin!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.communities)
          .set({ isActive: false })
          .where(eq(tables.communities.id, communityA));
        pendingRaceLogin = postLogin(app, credentials, {
          'x-forwarded-for': '198.51.100.220',
        });
        void pendingRaceLogin.then(ignore, ignore);
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (blocked < 1)
          throw new Error(
            'community-disable race never materialised: the login never blocked behind the disable'
          );
      });
      const raceResponse = await pendingRaceLogin;
      const raceCookie = raceResponse.headers.get('set-cookie')?.split(';')[0];
      assert.equal(
        raceResponse.status,
        401,
        'concurrent community disable must block and reject viewer login'
      );
      assert.equal(raceCookie, undefined);
      const remainingRows = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, viewerId));
      assert.equal(
        remainingRows.length,
        0,
        'no session row may remain after concurrent community disable'
      );
      await updateCommunity(communityA, { isActive: true });
      await status(
        me(preRaceCookie),
        401,
        'pre-race cookie must stay rejected after re-enable'
      );
      if (raceCookie) {
        await status(
          me(raceCookie),
          401,
          'raced login cookie must be rejected after re-enable'
        );
      }
      const postReenableRows = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, viewerId));
      assert.equal(
        postReenableRows.length,
        0,
        'no session row may revive after re-enable'
      );

      // PostgreSQL role-change lock race (#188): a concurrent role change
      // (editor -> viewer) must hold the same community -> users -> sessions
      // lock order as the session write, so the raced login either blocks and
      // then loses the authority gate (zero rows from the INSERT...SELECT's
      // role re-read) or was established before the change. Never a 5xx,
      // never a surviving pre-change session.
      const raceTargetEmail = `race-role-${tag}@example.test`;
      const [raceTarget] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: raceTargetEmail,
          role: 'editor',
          communityId: communityA,
        })
        .returning();
      const raceTargetId = raceTarget.id;
      // Registered for the cleanup phase: its community is deleted there and
      // users.community_id is NO ACTION on PostgreSQL.
      userIds.push(raceTargetId);
      await db.delete(sessions).where(eq(sessions.userId, raceTargetId));
      const raceTargetCredentials = {
        identifier: raceTargetEmail,
        derivedKey: stretchedKey,
      };
      let pendingRoleRaceLogin!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.users)
          .set({ role: 'viewer' })
          .where(eq(tables.users.id, raceTargetId));
        pendingRoleRaceLogin = postLogin(app, raceTargetCredentials, {
          'x-forwarded-for': '198.51.100.221',
        });
        void pendingRoleRaceLogin.then(ignore, ignore);
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (blocked < 1)
          throw new Error(
            'role-change race never materialised: the login never blocked behind the role change'
          );
      });
      const roleRaceResponse = await pendingRoleRaceLogin;
      assert.notEqual(
        roleRaceResponse.status,
        500,
        'a concurrent role change must never produce a 5xx'
      );
      const roleRaceCookie = roleRaceResponse.headers
        .get('set-cookie')
        ?.split(';')[0];
      // The INSERT...SELECT re-reads the role inside the write; the committed
      // change (editor -> viewer) no longer matches the read role, so the
      // gate yields zero rows and the attempt is the uniform 401.
      assert.equal(
        roleRaceResponse.status,
        401,
        'raced login must lose the authority gate, not survive the role change'
      );
      assert.equal(roleRaceCookie, undefined);
      const roleRaceRows = await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.userId, raceTargetId));
      assert.equal(
        roleRaceRows.length,
        0,
        'no session may survive a concurrent role change'
      );

      // PostgreSQL last-admin race (#188): two admins of one fresh community
      // demote each other via the HTTP app concurrently. Exactly one write
      // lands; the loser no longer holds user-management authority for the
      // community (the write re-reads the actor's active-admin role under the
      // community lock), so it is denied 403 — never a 5xx — and exactly one
      // active administrator remains. An isolated community keeps the shared
      // `adminEmail` account untouched for the later steps.
      const [raceCrossCommunity] = await db
        .insert(tables.communities)
        .values({ name: 'Race Cross', slug: `hono-${tag}-race-cross` })
        .returning();
      const raceCrossCommunityId = raceCrossCommunity.id;
      communityIds.push(raceCrossCommunityId);
      const raceCrossAdminAEmail = `race-crossadmina-${tag}@example.test`;
      const raceCrossAdminBEmail = `race-crossadminb-${tag}@example.test`;
      const [raceCrossAdminA] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: raceCrossAdminAEmail,
          role: 'admin',
          communityId: raceCrossCommunityId,
        })
        .returning();
      const raceCrossAdminAId = raceCrossAdminA.id;
      // Registered for the cleanup phase: its community is deleted there and
      // users.community_id is NO ACTION on PostgreSQL.
      userIds.push(raceCrossAdminAId);
      const [raceCrossAdminB] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: raceCrossAdminBEmail,
          role: 'admin',
          communityId: raceCrossCommunityId,
        })
        .returning();
      const raceCrossAdminBId = raceCrossAdminB.id;
      userIds.push(raceCrossAdminBId);
      const raceAdminACookie = await login(raceCrossAdminAEmail);
      const raceAdminBCookie = await login(raceCrossAdminBEmail);
      const demote = (id: number, cookie: string, body: unknown) =>
        send(app, `/v2/users/${id}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            cookie,
          },
          body: JSON.stringify(body),
        });
      const [crossA, crossB] = await Promise.allSettled([
        demote(raceCrossAdminBId, raceAdminACookie, { role: 'editor' }),
        demote(raceCrossAdminAId, raceAdminBCookie, { role: 'editor' }),
      ]);
      const crossStatuses = [crossA, crossB]
        .map((result) =>
          result.status === 'fulfilled' ? result.value.status : 500
        )
        .sort((left, right) => left - right);
      assert.equal(
        crossStatuses.filter((status) => status === 200).length,
        1,
        `exactly one cross-demotion must land, got ${crossStatuses.join(', ')}`
      );
      assert.deepEqual(
        crossStatuses,
        [200, 403],
        'the loser of the cross-demotion race no longer administers the community'
      );
      const crossRemaining = await db
        .select({ id: tables.users.id })
        .from(tables.users)
        .where(
          and(
            eq(tables.users.communityId, raceCrossCommunityId),
            eq(tables.users.role, 'admin'),
            eq(tables.users.isActive, true)
          )
        );
      assert.equal(
        crossRemaining.length,
        1,
        'exactly one active administrator must remain after the cross-demotion race'
      );

      // The same race aimed at the actors themselves, in an isolated
      // community holding exactly two administrators: two admins each try to
      // demote themselves concurrently. Both see the other going in, so the
      // first write is legal; the loser then has no other active admin to
      // leave behind and is refused 409 last_admin — exactly one active
      // administrator remains, never a 5xx.
      const [selfRaceCommunity] = await db
        .insert(tables.communities)
        .values({ name: 'Race Self', slug: `hono-${tag}-race-self` })
        .returning();
      const selfRaceCommunityId = selfRaceCommunity.id;
      communityIds.push(selfRaceCommunityId);
      const selfRaceAdminAEmail = `race-selfadmina-${tag}@example.test`;
      const selfRaceAdminBEmail = `race-selfadminb-${tag}@example.test`;
      const [selfRaceAdminA] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: selfRaceAdminAEmail,
          role: 'admin',
          communityId: selfRaceCommunityId,
        })
        .returning();
      const selfRaceAdminAId = selfRaceAdminA.id;
      userIds.push(selfRaceAdminAId);
      const [selfRaceAdminB] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: selfRaceAdminBEmail,
          role: 'admin',
          communityId: selfRaceCommunityId,
        })
        .returning();
      const selfRaceAdminBId = selfRaceAdminB.id;
      userIds.push(selfRaceAdminBId);
      const selfRaceACookie = await login(selfRaceAdminAEmail);
      const selfRaceBCookie = await login(selfRaceAdminBEmail);
      const [selfA, selfB] = await Promise.allSettled([
        demote(selfRaceAdminAId, selfRaceACookie, { role: 'editor' }),
        demote(selfRaceAdminBId, selfRaceBCookie, { role: 'editor' }),
      ]);
      const selfStatuses = [selfA, selfB]
        .map((result) =>
          result.status === 'fulfilled' ? result.value.status : 500
        )
        .sort((left, right) => left - right);
      assert.deepEqual(
        selfStatuses,
        [200, 409],
        'the loser of the self-demotion race must lose the last-admin guard'
      );
      const selfRemaining = await db
        .select({ id: tables.users.id })
        .from(tables.users)
        .where(
          and(
            eq(tables.users.communityId, selfRaceCommunityId),
            eq(tables.users.role, 'admin'),
            eq(tables.users.isActive, true)
          )
        );
      // The losing account keeps administration: the guard blocked its
      // demotion, it did not apply it.
      assert.equal(
        selfRemaining.length,
        1,
        'exactly one active administrator must remain after the self-demotion race'
      );
      // The refused account remains an active admin and keeps its authority:
      // the guard blocked the demotion, it did not apply it.
      const selfRequests = [
        { id: selfRaceAdminAId, result: selfA },
        { id: selfRaceAdminBId, result: selfB },
      ];
      const refused = selfRequests.find(
        (entry) =>
          entry.result.status === 'fulfilled' &&
          entry.result.value.status === 409
      );
      assert.ok(refused, 'one self-demotion must have been refused');
      const refusedRow = await db
        .select({
          role: tables.users.role,
          isActive: tables.users.isActive,
        })
        .from(tables.users)
        .where(eq(tables.users.id, refused.id));
      assert.equal(refusedRow[0]?.role, 'admin');
      assert.equal(refusedRow[0]?.isActive, true);

      // PostgreSQL cross-rule identity race (#188): two concurrent creates
      // whose identities cross-collide with each other (one account's
      // username is the other's email, both ways). The advisory locks
      // serialize the writers in a total order; exactly one insert lands,
      // the loser answers the uniform 409.
      const raceCrossCreateAdminCookie = await login(adminEmail);
      const crossEmailA = `cross-a-${tag}@example.test`;
      const crossEmailB = `cross-b-${tag}@example.test`;
      const crossCreate = (username: string, email: string) =>
        send(app, '/v2/users', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: raceCrossCreateAdminCookie,
          },
          body: JSON.stringify({
            username,
            email,
            role: 'viewer',
          }),
        });
      const [crossCreateA, crossCreateB] = await Promise.allSettled([
        crossCreate(crossEmailA, crossEmailB),
        crossCreate(crossEmailB, crossEmailA),
      ]);
      const crossCreateStatuses = [crossCreateA, crossCreateB]
        .map((result) =>
          result.status === 'fulfilled' ? result.value.status : 500
        )
        .sort((left, right) => left - right);
      assert.deepEqual(
        crossCreateStatuses,
        [201, 409],
        'concurrent cross-rule creates must yield exactly one 201 and one 409'
      );
      const crossSurvivors = await db
        .select({ id: tables.users.id })
        .from(tables.users)
        .where(
          inArray(tables.users.usernameNormalized, [crossEmailA, crossEmailB])
        );
      assert.equal(
        crossSurvivors.length,
        1,
        'exactly one account may survive a cross-rule create race'
      );
      // Registered for the cleanup phase: its community is deleted there and
      // users.community_id is NO ACTION on PostgreSQL.
      userIds.push(crossSurvivors[0]!.id);

      // PostgreSQL create-vs-PATCH identity race (#188): a create claiming
      // email E runs concurrently with a PATCH moving an existing user to the
      // same email E in the same community. Both paths lock community ->
      // identity -> users, so they serialize instead of deadlocking: exactly
      // one claims E, the other answers the uniform 409, never a 5xx.
      const idRacePatchEmail = `race-patch-${tag}@example.test`;
      const idRaceTargetCreate = await send(app, '/v2/users', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: raceCrossCreateAdminCookie,
        },
        body: JSON.stringify({
          username: `race-target-${tag}`,
          email: `race-target-${tag}@example.test`,
          role: 'viewer',
        }),
      });
      assert.equal(idRaceTargetCreate.status, 201);
      const idRaceTargetId = Number(
        ((await idRaceTargetCreate.json()) as { data: { id: number } }).data.id
      );
      userIds.push(idRaceTargetId);
      const [idRacedCreate, idRacedPatch] = await Promise.allSettled([
        send(app, '/v2/users', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: raceCrossCreateAdminCookie,
          },
          body: JSON.stringify({
            username: `race-new-${tag}`,
            email: idRacePatchEmail,
            role: 'viewer',
          }),
        }),
        send(app, `/v2/users/${idRaceTargetId}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            cookie: raceCrossCreateAdminCookie,
          },
          body: JSON.stringify({ email: idRacePatchEmail }),
        }),
      ]);
      const idRacedStatuses = [idRacedCreate, idRacedPatch].map((result) =>
        result.status === 'fulfilled' ? result.value.status : 500
      );
      assert.ok(
        idRacedStatuses.every((status) => status < 500),
        `create-vs-PATCH identity race must never answer 5xx (${idRacedStatuses.join(',')})`
      );
      const idRaceEmailHolders = await db
        .select({ id: tables.users.id })
        .from(tables.users)
        .where(eq(tables.users.emailNormalized, idRacePatchEmail));
      assert.equal(
        idRaceEmailHolders.length,
        1,
        'exactly one account may hold the raced email'
      );
      if (idRacedStatuses[0] === 201) {
        const created = (await (
          idRacedCreate as PromiseFulfilledResult<Response>
        ).value
          .clone()
          .json()) as { data: { id: number } };
        if (created.data.id !== idRaceTargetId) userIds.push(created.data.id);
      }
      assert.deepEqual(
        [...idRacedStatuses].sort((left, right) => left - right),
        idRacedStatuses[0] === 201 ? [201, 409] : [200, 409],
        `exactly one of create/PATCH claims the email (${idRacedStatuses.join(',')})`
      );

      // PostgreSQL reset-vs-old-key login race (#188): an admin assisted
      // reset for user U races a login of U with the OLD key. Whatever the
      // outcome order, the raced account must be left with no live session —
      // either the login loses the verifier-anchored gate (reset committed
      // first) or the reset's coupled revocation deletes the freshly minted
      // session (login committed first).
      const resetRaceEmail = `reset-race-${tag}@example.test`;
      const [resetRaceUser] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: resetRaceEmail,
          role: 'editor',
          communityId: communityA,
        })
        .returning();
      const resetRaceUserId = resetRaceUser.id;
      userIds.push(resetRaceUserId);
      const resetRaceAdminCookie = await login(adminEmail);
      const [resetResult, loginResult] = await Promise.allSettled([
        send(app, `/v2/users/${resetRaceUserId}/password-reset`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: resetRaceAdminCookie,
          },
          body: JSON.stringify({
            algorithm: ARGON2ID_ALGORITHM,
            salt: stretchedSalt,
            params: JSON.parse(ARGON2ID_PARAMS_JSON),
            // A NEW verifier, not the stored one.
            derivedKey: wrongKey,
          }),
        }),
        postLogin(
          app,
          { identifier: resetRaceEmail, derivedKey: stretchedKey },
          { 'x-forwarded-for': '198.51.100.222' }
        ),
      ]);
      assert.equal(
        resetResult.status === 'fulfilled' ? resetResult.value.status : 500,
        204,
        'the assisted reset must succeed regardless of the race outcome'
      );
      const racedLoginStatus =
        loginResult.status === 'fulfilled' ? loginResult.value.status : 500;
      assert.ok(
        racedLoginStatus === 200 || racedLoginStatus === 401,
        `the raced login must answer 200 or 401, never ${racedLoginStatus}`
      );
      const liveSessions = await db
        .select({
          revokedAt: sessions.revokedAt,
          expiresAt: sessions.expiresAt,
        })
        .from(sessions)
        .where(eq(sessions.userId, resetRaceUserId));
      const liveAfter = liveSessions.filter(
        (row) =>
          row.revokedAt === null &&
          typeof row.expiresAt === 'number' &&
          row.expiresAt > Date.now()
      );
      assert.equal(
        liveAfter.length,
        0,
        'no session of the raced account may survive the reset'
      );
      // And the old key is dead going forward.
      await status(
        postLogin(
          app,
          { identifier: resetRaceEmail, derivedKey: stretchedKey },
          { 'x-forwarded-for': '198.51.100.222' }
        ),
        401
      );
    }

    // Concurrent duplicate-identity create (#188, both dialects): two
    // same-community creates racing the same normalized identifier — the
    // unique indexes decide the loser. Exactly one 201 and one 409, never a
    // 5xx, and exactly one row lands.
    const raceCreateAdminCookie = await login(adminEmail);
    const raceCreateEmail = `race-create-${tag}@example.test`;
    const raceCreateUsername = `racecreate${tag.replace(/-/g, '').slice(0, 12)}`;
    const createRace = () =>
      send(app, '/v2/users', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: raceCreateAdminCookie,
        },
        body: JSON.stringify({
          username: raceCreateUsername,
          email: raceCreateEmail,
          role: 'viewer',
        }),
      });
    const [createA, createB] = await Promise.allSettled([
      createRace(),
      createRace(),
    ]);
    const createStatuses = [createA, createB]
      .map((result) =>
        result.status === 'fulfilled' ? result.value.status : 500
      )
      .sort((left, right) => left - right);
    assert.deepEqual(
      createStatuses,
      [201, 409],
      'concurrent same-identifier creates must yield exactly one 201 and one 409'
    );
    const raceCreated = await db
      .select({ id: tables.users.id })
      .from(tables.users)
      .where(
        eq(tables.users.emailNormalized, normalizeSearchText(raceCreateEmail))
      );
    assert.equal(
      raceCreated.length,
      1,
      'exactly one account may survive a duplicate-identity race'
    );
    // The cleanup phase deletes seeded users before their communities; the
    // raced account must be registered there or the final community delete
    // violates users.community_id NO ACTION.
    userIds.push(raceCreated[0]!.id);

    // Slice 7 audit existence & content-freedom contract on both SQLite and PostgreSQL (#145)
    const slice7AdminCookie = await login(adminEmail);
    const patchCommunity = (
      body: unknown,
      extraHeaders: Record<string, string> = {}
    ) =>
      send(app, '/v2/community', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: slice7AdminCookie,
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      });
    await status(
      patchCommunity({ name: 'Hono Sensitive Name', visibility: 'public' }),
      200
    );
    await status(patchCommunity({ visibility: 'public' }), 200);
    await status(patchCommunity({ visibility: 'private' }), 200);

    const communityAudits = await db
      .select()
      .from(tables.auditEntries)
      .where(
        and(
          eq(tables.auditEntries.communityId, communityA),
          like(tables.auditEntries.action, 'community.%'),
          eq(tables.auditEntries.resourceType, 'community')
        )
      )
      .orderBy(asc(tables.auditEntries.id));
    assert.deepEqual(
      communityAudits.map((row: any) => row.action),
      ['community.visibility.public', 'community.visibility.private'],
      'effective visibility transitions must emit content-free audit rows without no-op duplicates'
    );
    for (const row of communityAudits) {
      const validated = validateContentFreeAuditEntry({
        communityId: row.communityId,
        actorId: row.actorId,
        action: row.action,
        resourceType: row.resourceType,
        resourceIds: row.resourceIds,
        outcome: row.outcome,
        ipAddress: row.ipAddress,
        userAgent: row.userAgent,
      });
      assert.equal(validated.communityId, communityA);
      assert.equal(validated.actorId, adminId);
      assert.equal(validated.resourceType, 'community');
      assert.deepEqual(validated.resourceIds, [communityA]);
      assert.equal(validated.outcome, 'success');
      assert.equal(validated.ipAddress, null);
      assert.equal(validated.userAgent, null);
      const serialized = JSON.stringify(row);
      assert.ok(!serialized.includes('Hono Sensitive Name'));
      assert.ok(!serialized.includes(adminEmail));
    }

    const importStorageMap = new Map<
      string,
      { bytes: Uint8Array; contentType?: string; uploaded: Date }
    >();
    const importStorage = {
      read: async (
        storageKey: string,
        range?: { start: number; end: number }
      ) => {
        const entry = importStorageMap.get(storageKey);
        if (!entry) return null;
        return {
          size: entry.bytes.byteLength,
          body: range
            ? entry.bytes.subarray(range.start, range.end + 1)
            : entry.bytes,
        };
      },
      put: async (
        storageKey: string,
        stream: ReadableStream<Uint8Array>,
        opts: { contentType?: string; sha256?: string }
      ) => {
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            total += value.byteLength;
          }
        }
        const merged = new Uint8Array(total);
        let pos = 0;
        for (const chunk of chunks) {
          merged.set(chunk, pos);
          pos += chunk.byteLength;
        }
        if (
          opts.sha256 !== undefined &&
          createHash('sha256').update(merged).digest('hex') !== opts.sha256
        ) {
          throw new StorageChecksumMismatchError();
        }
        importStorageMap.set(storageKey, {
          bytes: merged,
          contentType: opts.contentType,
          uploaded: instant,
        });
        return { size: total };
      },
      delete: async (storageKey: string) => {
        importStorageMap.delete(storageKey);
      },
      list: async (opts?: { prefix?: string }) => {
        const prefix = opts?.prefix ?? '';
        const entries = [...importStorageMap.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => ({ key, uploaded: entry.uploaded }));
        return { entries, truncated: false };
      },
    };
    const importApp = createHonoApp({
      ...options,
      storage: importStorage,
      mediaCleanup: new MediaCleanupCoordinator(database, importStorage),
    });
    const buildImportMultipart = (opts: {
      kind?: 'places' | 'speakers' | 'stories';
      csvFilename?: string;
      csvText?: string;
      /** Extra text fields (e.g. `mediaFileIds`, #282), sent after `kind`. */
      fields?: Record<string, string>;
      mediaParts?: Array<{
        fieldName?: string;
        filename: string;
        contentType: string;
        bytes: Uint8Array;
      }>;
    }) => {
      const boundary = `contract-imp-${crypto.randomUUID()}`;
      const parts: Buffer[] = [];
      if (opts.kind !== undefined) {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\n${opts.kind}\r\n`
          )
        );
      }
      for (const [name, value] of Object.entries(opts.fields ?? {})) {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
          )
        );
      }
      if (opts.csvText !== undefined) {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${opts.csvFilename ?? 'import.csv'}"\r\nContent-Type: text/csv\r\n\r\n` +
              opts.csvText +
              '\r\n'
          )
        );
      }
      for (const mediaPart of opts.mediaParts ?? []) {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${mediaPart.fieldName ?? 'media'}"; filename="${mediaPart.filename}"\r\nContent-Type: ${mediaPart.contentType}\r\n\r\n`
          ),
          Buffer.from(mediaPart.bytes),
          Buffer.from('\r\n')
        );
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      return {
        body: Buffer.concat(parts),
        contentType: `multipart/form-data; boundary=${boundary}`,
      };
    };

    if (dialectOf(database) === 'postgresql') {
      // PostgreSQL SELECT ... FOR UPDATE race (#145): concurrent toggle waiting
      // on a committed visibility flip must observe the updated visibility and
      // emit zero duplicate audit entries.
      let pendingToggle!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.communities)
          .set({ publicStories: true })
          .where(eq(tables.communities.id, communityA));
        pendingToggle = patchCommunity(
          { visibility: 'public' },
          { 'x-forwarded-for': '198.51.100.221' }
        );
        void pendingToggle.then(ignore, ignore);
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (blocked < 1)
          throw new Error(
            'community-toggle race never materialised: the toggle never blocked behind the flip'
          );
      });
      assert.equal((await pendingToggle).status, 200);
      const auditsAfterLock = await db
        .select()
        .from(tables.auditEntries)
        .where(
          and(
            eq(tables.auditEntries.communityId, communityA),
            like(tables.auditEntries.action, 'community.%'),
            eq(tables.auditEntries.resourceType, 'community')
          )
        )
        .orderBy(asc(tables.auditEntries.id));
      assert.equal(
        auditsAfterLock.length,
        2,
        'concurrent public toggle blocked behind FOR UPDATE must not emit duplicate audit'
      );

      // Two simultaneous private toggles: only the first effective change emits an audit
      const [t1, t2] = await Promise.all([
        patchCommunity({ visibility: 'private' }),
        patchCommunity({ visibility: 'private' }),
      ]);
      assert.equal(t1.status, 200);
      assert.equal(t2.status, 200);
      const auditsAfterBurst = await db
        .select()
        .from(tables.auditEntries)
        .where(
          and(
            eq(tables.auditEntries.communityId, communityA),
            like(tables.auditEntries.action, 'community.%'),
            eq(tables.auditEntries.resourceType, 'community')
          )
        )
        .orderBy(asc(tables.auditEntries.id));
      assert.deepEqual(
        auditsAfterBurst.map((row: any) => row.action),
        [
          'community.visibility.public',
          'community.visibility.private',
          'community.visibility.private',
        ]
      );

      // PostgreSQL concurrent story_places insert vs DELETE /v2/places/:id race:
      // must block behind the uncommitted FK lock, then return 409 without
      // cascading the link or deleting attachments.
      const [racePlace] = await db
        .insert(tables.places)
        .values({ communityId: communityA, name: 'PG Race Place' })
        .returning();
      const [raceStory] = await db
        .insert(tables.stories)
        .values({
          communityId: communityA,
          title: 'PG Race Story',
          slug: `pg-race-${tag}`,
          language: 'en',
          privacyLevel: 'editors',
          isRestricted: false,
        })
        .returning();
      const [raceAttachment] = await db
        .insert(tables.attachments)
        .values({
          communityId: communityA,
          fileId: fileIds[0],
          ownerType: 'place',
          ownerId: racePlace.id,
          role: 'place_photo',
          ordinal: 0,
          createdAt: instant,
        })
        .returning();

      let pendingDelete!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx.insert(tables.storyPlaces).values({
          communityId: communityA,
          storyId: raceStory.id,
          placeId: racePlace.id,
          sortOrder: 0,
        });
        pendingDelete = send(app, `/v2/places/${racePlace.id}`, {
          method: 'DELETE',
          headers: {
            cookie: slice7AdminCookie,
            'x-forwarded-for': '198.51.100.222',
          },
        });
        void pendingDelete.then(ignore, ignore);
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (blocked < 1)
          throw new Error(
            'story_places race never materialised: the places delete never blocked behind the insert'
          );
      });
      assert.equal(
        (await pendingDelete).status,
        409,
        'concurrent story_places insert must cause DELETE /v2/places to return 409'
      );
      assert.equal(
        (
          await db
            .select()
            .from(tables.storyPlaces)
            .where(eq(tables.storyPlaces.placeId, racePlace.id))
        ).length,
        1
      );
      assert.equal(
        (
          await db
            .select()
            .from(tables.attachments)
            .where(eq(tables.attachments.id, raceAttachment.id))
        ).length,
        1
      );

      // Slice 10 (#137): concurrent failed logins on one account must not
      // lose a counter update. `recordLoginFailure` writes the per-account and
      // per-IP rows in one transaction; two simultaneous attempts must both
      // land, and the counter must equal the attempt count (no lost update).
      const authThrottle = tables.authThrottle;
      const accountKey = await new HonoAuthRepository(
        database as Database
      ).accountThrottleKey(viewerId, serverSecret);
      const ipKey = await new HonoAuthRepository(
        database as Database
      ).ipThrottleKey('203.0.113.250', serverSecret);
      await db
        .delete(authThrottle)
        .where(inArray(authThrottle.key, [accountKey, ipKey]));
      // The per-IP key is derived from the client IP header, so the burst must
      // present the same address the assertion below hashes (SPEC-V2 §6.8:
      // the per-IP counter is keyed on the client IP alone).
      const burst = await Promise.all(
        [0, 1, 2, 3].map(() =>
          postLogin(
            app,
            { identifier: viewerEmail, derivedKey: wrongKey },
            { 'x-forwarded-for': '203.0.113.250' }
          )
        )
      );
      assert.ok(
        burst.every((response) => response.status === 401),
        'every concurrent wrong-key attempt must answer the uniform 401'
      );
      const throttleRows = await db
        .select()
        .from(authThrottle)
        .where(eq(authThrottle.key, accountKey));
      assert.equal(
        throttleRows.length,
        1,
        'concurrent failures must update one per-account row, not fork it'
      );
      assert.equal(
        throttleRows[0].failures,
        4,
        'concurrent failed logins must not lose a counter update'
      );
      const ipRows = await db
        .select()
        .from(authThrottle)
        .where(eq(authThrottle.key, ipKey));
      assert.equal(ipRows[0].failures, 4);

      // Slice 10 (finding 3): the backoff branch must actually execute on
      // every backend. `AUTH_THROTTLE_MAX_FAILURES` failures block the account
      // for exactly `now + authThrottleBackoffMs(...)`, and the next attempt
      // with the *correct* key is still the uniform 401. On PostgreSQL this is
      // also what exercises the `bigint` cast on `blocked_until`: an inferred
      // int4 parameter would overflow on a millisecond value (22003), so a
      // green assertion here is the evidence the last commit's fix works.
      const throttleNow = new Date('2026-11-11T15:00:00Z');
      const previousInstant = instant;
      instant = throttleNow;
      const authRepository = new HonoAuthRepository(database as Database);
      const backoffAccountKey = await authRepository.accountThrottleKey(
        backoffUser.id,
        serverSecret
      );
      const unknownIp = '198.51.100.77';
      const unknownIpKey = await authRepository.ipThrottleKey(
        unknownIp,
        serverSecret
      );
      // The account failures use one address and the correct-key attempt a
      // different one, so only the per-account brake can reject it.
      const accountIp = '198.51.100.10';
      const freshIp = '198.51.100.11';
      const accountIpKey = await authRepository.ipThrottleKey(
        accountIp,
        serverSecret
      );
      await db
        .delete(authThrottle)
        .where(
          inArray(authThrottle.key, [
            backoffAccountKey,
            unknownIpKey,
            accountIpKey,
          ])
        );
      for (
        let attempt = 0;
        attempt < AUTH_THROTTLE_MAX_FAILURES;
        attempt += 1
      ) {
        await status(
          postLogin(
            app,
            { identifier: backoffEmail, derivedKey: wrongKey },
            { 'x-forwarded-for': accountIp }
          ),
          401,
          'a failed login must answer the uniform 401'
        );
      }
      const backoffState = await authRepository.throttleState(
        backoffAccountKey,
        throttleNow.getTime()
      );
      assert.equal(backoffState.failures, AUTH_THROTTLE_MAX_FAILURES);
      assert.equal(backoffState.blocked, true);
      assert.equal(
        backoffState.blockedUntil,
        throttleNow.getTime() +
          authThrottleBackoffMs(AUTH_THROTTLE_MAX_FAILURES),
        'blocked_until must be now + the policy backoff'
      );
      await status(
        postLogin(
          app,
          { identifier: backoffEmail, derivedKey: stretchedKey },
          { 'x-forwarded-for': freshIp }
        ),
        401,
        'the correct key must still be refused while the account is blocked'
      );
      // The same backoff on the per-IP counter, driven only by unresolved
      // identifiers (finding 2: the per-IP brake must bound guessing).
      for (
        let attempt = 0;
        attempt < AUTH_THROTTLE_MAX_FAILURES;
        attempt += 1
      ) {
        await status(
          postLogin(
            app,
            {
              identifier: `nobody-${tag}-${attempt}@example.test`,
              derivedKey: wrongKey,
            },
            { 'x-forwarded-for': unknownIp }
          ),
          401,
          'an unknown identifier must answer the uniform 401'
        );
      }
      const unknownIpState = await authRepository.throttleState(
        unknownIpKey,
        throttleNow.getTime()
      );
      assert.equal(unknownIpState.failures, AUTH_THROTTLE_MAX_FAILURES);
      assert.equal(
        unknownIpState.blockedUntil,
        throttleNow.getTime() +
          authThrottleBackoffMs(AUTH_THROTTLE_MAX_FAILURES),
        'the per-IP backoff must be enforced on unresolved attempts'
      );
      await status(
        postLogin(
          app,
          { identifier: backoffEmail, derivedKey: stretchedKey },
          { 'x-forwarded-for': unknownIp }
        ),
        401,
        'a blocked address must not authenticate even with the correct key'
      );
      await db
        .delete(authThrottle)
        .where(
          inArray(authThrottle.key, [
            backoffAccountKey,
            unknownIpKey,
            accountIpKey,
          ])
        );
      instant = previousInstant;

      // Slice 10: a wrapped-bcrypt upgrade is atomic — verifier, salt, params
      // and algorithm land together, guarded by the re-read `password_hash`.
      // A concurrent verifier change between the read and the write makes the
      // login fail closed with the row unchanged.
      const [wrappedAccount] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: `wrapped-pg-${tag}@example.test`,
          username: `wrapped_pg_${tag}`,
          role: 'member',
          communityId: communityA,
          passwordAlgorithm: 'client-bcrypt-rails+sha256',
          passwordSalt: 'c2FsdA==',
          passwordParams: JSON.stringify({ cost: 12 }),
          passwordVerifier: await sha256Hex(wrappedKey),
        })
        .returning();
      userIds.push(wrappedAccount.id);
      // Slice 10 (#137): a login and a password change issued while a
      // concurrent reset holds the users row must both resolve to the
      // authority gate — the login to the uniform 401, the password change to
      // 409 — never a 5xx. The reset's uncommitted row is invisible to the
      // readers; only the coupled writes can see it, through the lock.
      const coupledEmail = `coupled-pg-${tag}@example.test`;
      const loginCoupledEmail = `coupled-pg-login-${tag}@example.test`;
      const [coupledAccount] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: coupledEmail,
          username: `coupled_pg_${tag}`,
          role: 'viewer',
          communityId: communityA,
        })
        .returning();
      const [loginCoupledAccount] = await db
        .insert(tables.users)
        .values({
          ...userDefaults,
          email: loginCoupledEmail,
          username: `coupled_pg_login_${tag}`,
          role: 'viewer',
          communityId: communityA,
        })
        .returning();
      userIds.push(coupledAccount.id, loginCoupledAccount.id);
      const coupledCookie = await login(coupledEmail);
      const newSalt = Buffer.from(
        crypto.getRandomValues(new Uint8Array(16))
      ).toString('base64');
      // Case A — the password change loses the coupled write (409). The
      // reset's uncommitted row is invisible to the readers; the change's
      // coupled verifier update then blocks behind our row lock, and once
      // the reset commits it matches zero rows and rolls back — 401 at the
      // session gate or 5xx would not prove that, 409 proves the write was
      // the losing side.
      let pendingChange!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.users)
          .set({ passwordVerifier: 'reset-during-coupled-write' })
          .where(eq(tables.users.id, coupledAccount.id));
        pendingChange = send(app, '/v2/auth/password', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: coupledCookie,
            'x-forwarded-for': '198.51.100.211',
          },
          body: JSON.stringify({
            currentDerivedKey: stretchedKey,
            algorithm: ARGON2ID_ALGORITHM,
            salt: newSalt,
            params: { memoryKiB: 19 * 1024, iterations: 2, parallelism: 1 },
            derivedKey: toHex(crypto.getRandomValues(new Uint8Array(32))),
          }),
        });
        pendingChange.then(ignore, ignore);
        const observed = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (observed < 1)
          throw new Error(
            'coupled-write race never materialised: the password change never blocked behind the reset'
          );
      });
      // Case B — a login racing the same reset loses the authority gate and
      // answers the uniform 401 without a session. Its authority-gated
      // INSERT ... SELECT FOR SHARE blocks behind our row lock; once the
      // reset commits it matches zero rows, so no session can be written.
      let pendingLogin!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.users)
          .set({ passwordVerifier: 'reset-during-coupled-write' })
          .where(eq(tables.users.id, loginCoupledAccount.id));
        pendingLogin = postLogin(
          app,
          { identifier: loginCoupledEmail, derivedKey: stretchedKey },
          { 'x-forwarded-for': '198.51.100.210' }
        );
        pendingLogin.then(ignore, ignore);
        const observed = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (observed < 1)
          throw new Error(
            'reset race never materialised: the login never blocked behind the reset'
          );
      });
      const [changeResponse, loginResponse] = await Promise.all([
        pendingChange,
        pendingLogin,
      ]);
      assert.equal(
        loginResponse.status,
        401,
        'a login racing a coupled password change must answer the uniform 401, never a 5xx'
      );
      assert.equal(
        loginResponse.headers.get('set-cookie'),
        null,
        'the raced login must not issue a session cookie'
      );
      // The requests were observed blocked behind the reset, which then
      // committed — so the change loses the coupled write (409, not a 401 at
      // the session gate and not a 5xx) and the login loses the authority
      // gate (401, never a session cookie).
      assert.equal(
        changeResponse.status,
        409,
        `a password change racing a coupled password change must lose the coupled write and answer 409 (got ${changeResponse.status})`
      );
      const coupledAfter = await db
        .select()
        .from(tables.users)
        .where(eq(tables.users.id, coupledAccount.id));
      assert.equal(
        coupledAfter[0]!.passwordVerifier,
        'reset-during-coupled-write',
        'the concurrent reset must hold the verifier write'
      );
      const coupledSessions = await db
        .select({
          id: sessions.id,
          userId: sessions.userId,
          revokedAt: sessions.revokedAt,
          createdAt: sessions.createdAt,
        })
        .from(sessions)
        .where(
          inArray(sessions.userId, [coupledAccount.id, loginCoupledAccount.id])
        );
      // The concurrent verifier change revokes every earlier session, so after
      // a lost coupled write no live (unrevoked) session may exist: neither a
      // newly minted one nor a rotated copy of the presented one. Same for the
      // login account: its reset revokes the earlier sessions and the losing
      // login must not mint or rotate one.
      assert.equal(
        coupledSessions.filter(
          (row: { revokedAt: unknown }) => row.revokedAt == null
        ).length,
        0,
        'a lost coupled write must not mint or rotate a session'
      );
      // Slice 10 (#137): a password change racing a community deactivation
      // must never 5xx and must end consistent on both orderings of the
      // community row. The coupled password write takes the community lock
      // (FOR SHARE) before its verifier write and its session revoke; the
      // disable takes the same row (FOR UPDATE) first behind this open
      // transaction. Both paths order community → users → sessions, so PG
      // never aborts either side with a deadlock. The committed deactivation
      // wins: the coupled authority gate matches zero rows when it finally
      // runs, rolling the pair back and answering 409.
      if (dialectOf(database) === 'postgresql') {
        const deactivationEmail = `deactivation-pg-${tag}@example.test`;
        const [deactivationCommunity] = await db
          .insert(tables.communities)
          .values({ name: 'Deactivation Race', slug: `hono-${tag}-c` })
          .returning();
        communityIds.push(deactivationCommunity.id);
        const [deactivationAccount] = await db
          .insert(tables.users)
          .values({
            ...userDefaults,
            email: deactivationEmail,
            username: `deactivation_pg_${tag}`,
            role: 'viewer',
            communityId: deactivationCommunity.id,
          })
          .returning();
        userIds.push(deactivationAccount.id);
        const deactivationCookie = await login(deactivationEmail);
        const deactivationSalt = Buffer.from(
          crypto.getRandomValues(new Uint8Array(16))
        ).toString('base64');
        let pendingDeactivationChange!: Promise<Response>;
        await db.transaction(async (tx: any) => {
          await tx
            .update(tables.communities)
            .set({ isActive: false })
            .where(eq(tables.communities.id, deactivationCommunity.id));
          pendingDeactivationChange = send(app, '/v2/auth/password', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: deactivationCookie,
              'x-forwarded-for': '198.51.100.212',
            },
            body: JSON.stringify({
              currentDerivedKey: stretchedKey,
              algorithm: ARGON2ID_ALGORITHM,
              salt: deactivationSalt,
              params: { memoryKiB: 19 * 1024, iterations: 2, parallelism: 1 },
              derivedKey: toHex(crypto.getRandomValues(new Uint8Array(32))),
            }),
          });
          pendingDeactivationChange.then(ignore, ignore);
          const observed = await waitForBlocked(tx, 1, Date.now() + 4000);
          if (observed < 1)
            throw new Error(
              'deactivation race never materialised: the password change never blocked behind the disable'
            );
        });
        const deactivationResponse = await pendingDeactivationChange;
        assert.equal(
          deactivationResponse.status,
          409,
          `a password change racing a community deactivation must lose the authority gate and answer 409, never a 5xx (got ${deactivationResponse.status})`
        );
        // The disable's committed authority revokes every session of the
        // account; the losing coupled write must not mint one either.
        const deactivationRows = await db
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.userId, deactivationAccount.id));
        assert.equal(
          deactivationRows.length,
          0,
          'a deactivation that wins the race must revoke every session and the coupled write must not mint one'
        );
        const deactivationPassword = await db
          .select({ passwordVerifier: tables.users.passwordVerifier })
          .from(tables.users)
          .where(eq(tables.users.id, deactivationAccount.id));
        assert.equal(
          deactivationPassword[0]!.passwordVerifier,
          stretchedVerifier,
          'the losing coupled write must roll back, leaving the stored verifier unchanged'
        );
        await updateCommunity(deactivationCommunity.id, { isActive: true });
        await status(
          me(deactivationCookie),
          401,
          'the pre-race cookie must stay rejected after re-enable'
        );
      }
      // Slice 11b-A cross-user redemption lock order: A redeems its own
      // admin-issued code while presenting B's cookie and B does the mirror
      // image. Both transactions delete the same two session rows, so they
      // must take them under one deterministic order — otherwise each holds
      // its own session while waiting for the other's and PG aborts one with a
      // deadlock. The community row lock below parks both redemptions at the
      // same point so the session phase really overlaps (a race that never
      // forms must fail, not pass silently).
      if (dialectOf(database) === 'postgresql') {
        const lockAEmail = `redeem-lock-a-${tag}@example.test`;
        const lockBEmail = `redeem-lock-b-${tag}@example.test`;
        const lockAccounts: Array<{ id: number; email: string }> = [];
        for (const [email, username] of [
          [lockAEmail, `redeem_lock_a_${tag}`],
          [lockBEmail, `redeem_lock_b_${tag}`],
        ] as const) {
          const [row] = await db
            .insert(tables.users)
            .values({
              ...userDefaults,
              email,
              username,
              role: 'admin',
              communityId: communityA,
            })
            .returning();
          userIds.push(row.id);
          lockAccounts.push({ id: row.id, email });
        }
        const [lockAccountA, lockAccountB] = lockAccounts as [
          { id: number; email: string },
          { id: number; email: string },
        ];
        const cookieA = await login(lockAccountA.email);
        const cookieB = await login(lockAccountB.email);
        const nowMs = instant.getTime();
        const codes: string[] = [];
        for (const account of [lockAccountA, lockAccountB]) {
          const rawCode = toBase64Url(
            crypto.getRandomValues(new Uint8Array(16))
          );
          codes.push(rawCode);
          await db.insert(tables.loginCodes).values({
            communityId: communityA,
            userId: account.id,
            purpose: 'admin_issued',
            codeHash: await sha256Hex(rawCode),
            createdBy: account.id,
            createdAt: nowMs,
            expiresAt: nowMs + ADMIN_ISSUED_CODE_TTL_MS,
            usedAt: null,
            supersededAt: null,
          });
        }
        const redeemWith = (rawCode: string, cookie: string, ip: string) =>
          send(app, '/v2/auth/recovery/redeem', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie,
              'x-forwarded-for': ip,
            },
            body: JSON.stringify({ code: rawCode }),
          });
        let pendingRedeemA!: Promise<Response>;
        let pendingRedeemB!: Promise<Response>;
        await db.transaction(async (tx: any) => {
          // Park both redemptions at session-lock acquisition (#255): the
          // community lock is FOR SHARE so both pass it concurrently, then
          // both queue on the session rows this transaction holds. Releasing
          // the rows lets each take its first lock at once, so an unsafe
          // (own-session-first) order deadlocks deterministically.
          await tx.execute(
            sql`select id from sessions where user_id in (${lockAccountA.id}, ${lockAccountB.id}) order by id for update`
          );
          pendingRedeemA = redeemWith(codes[0]!, cookieB, '198.51.100.230');
          pendingRedeemB = redeemWith(codes[1]!, cookieA, '198.51.100.231');
          pendingRedeemA.then(ignore, ignore);
          pendingRedeemB.then(ignore, ignore);
          const blocked = await waitForBlocked(tx, 2, Date.now() + 4000);
          if (blocked < 2)
            throw new Error(
              'cross-user redeem race never materialised: both redemptions did not block behind the session locks'
            );
        });
        const [redeemA, redeemB] = await Promise.all([
          pendingRedeemA,
          pendingRedeemB,
        ]);
        assert.equal(
          redeemA.status,
          200,
          `cross-user redemption must not deadlock (got ${redeemA.status})`
        );
        assert.equal(
          redeemB.status,
          200,
          `cross-user redemption must not deadlock (got ${redeemB.status})`
        );
        for (const account of [lockAccountA, lockAccountB]) {
          const live = await db
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.userId, account.id));
          assert.equal(
            live.length,
            1,
            'each redemption must leave exactly one fresh session and revoke the presented cross-user one'
          );
        }
        const lockCodeRows = await db
          .select({ usedAt: tables.loginCodes.usedAt })
          .from(tables.loginCodes)
          .where(eq(tables.loginCodes.communityId, communityA));
        const consumedCodes = lockCodeRows.filter(
          (row: { usedAt: unknown }) => row.usedAt !== null
        );
        assert.equal(
          consumedCodes.length,
          2,
          'both redeemed admin-issued codes must be consumed exactly once'
        );
      }
      // PR #252 bot finding 2: the password-upgrade login path must take the
      // same deterministic session-lock order as the redemption path. A
      // redemption (A presenting B's cookie) deletes A's sessions then B's
      // presented row while B's password-upgrade login (B presenting A's
      // cookie) deletes B's sessions then A's presented row; before the
      // ordered union lock both transactions could hold one session row while
      // waiting for the other in reverse order and PostgreSQL aborted one
      // with a deadlock. The community row lock below parks both writers at
      // the same point so the session phase really overlaps (a race that never
      // forms must fail, not pass silently).
      if (dialectOf(database) === 'postgresql') {
        const lockUpgradeAEmail = `upglock-a-${tag}@example.test`;
        // B is the wrapped (upgrade-eligible) account so the redeem (A
        // presenting B's cookie) and the upgrade login (B presenting A's
        // cookie) revoke each other's presented session row and form the
        // reciprocal A<->B session-lock cycle the deadlock guard must see.
        const lockUpgradeBEmail = `upglock-b-${tag}@example.test`;
        const [lockUpgradeAccountA] = await db
          .insert(tables.users)
          .values({
            ...userDefaults,
            email: lockUpgradeAEmail,
            username: `upglock_a_${tag}`,
            role: 'admin',
            communityId: communityA,
          })
          .returning();
        userIds.push(lockUpgradeAccountA.id);
        const [lockUpgradeAccountB] = await db
          .insert(tables.users)
          .values({
            ...userDefaults,
            email: lockUpgradeBEmail,
            username: `upglock_b_${tag}`,
            role: 'admin',
            communityId: communityA,
            passwordAlgorithm: 'client-bcrypt-rails+sha256',
            passwordSalt: 'c2FsdA==',
            passwordParams: JSON.stringify({ cost: 12 }),
            passwordVerifier: await sha256Hex(wrappedKey),
          })
          .returning();
        userIds.push(lockUpgradeAccountB.id);
        const lockUpgradeCookieA = await login(lockUpgradeAccountA.email);
        const oldHashA = await sha256Hex(
          lockUpgradeCookieA.slice('ts_session='.length)
        );
        // Issue B an existing session without upgrading its wrapped verifier
        // (an admin_issued redeem without a password keeps B upgrade-eligible).
        const setupCodeB = toBase64Url(
          crypto.getRandomValues(new Uint8Array(16))
        );
        await db.insert(tables.loginCodes).values({
          communityId: communityA,
          userId: lockUpgradeAccountB.id,
          purpose: 'admin_issued',
          codeHash: await sha256Hex(setupCodeB),
          createdBy: lockUpgradeAccountB.id,
          createdAt: instant.getTime(),
          expiresAt: instant.getTime() + ADMIN_ISSUED_CODE_TTL_MS,
          usedAt: null,
          supersededAt: null,
        });
        const setupRedeemB = await send(app, '/v2/auth/recovery/redeem', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.200',
          },
          body: JSON.stringify({ code: setupCodeB }),
        });
        assert.equal(
          setupRedeemB.status,
          200,
          `setup redeem for wrapped B failed: ${await setupRedeemB.text()}`
        );
        const lockUpgradeCookieB = setupRedeemB.headers
          .get('set-cookie')!
          .split(';')[0];
        assert.ok(lockUpgradeCookieB.startsWith('ts_session='));
        const oldHashB = await sha256Hex(
          lockUpgradeCookieB.slice('ts_session='.length)
        );
        const [seededWrappedB] = await db
          .select({ passwordAlgorithm: tables.users.passwordAlgorithm })
          .from(tables.users)
          .where(eq(tables.users.id, lockUpgradeAccountB.id));
        assert.equal(
          seededWrappedB.passwordAlgorithm,
          'client-bcrypt-rails+sha256',
          'B must remain wrapped and upgrade-eligible before the race starts'
        );
        // Only A carries a redeemable code for the race; A's redeem presents B's cookie.
        const rawCode = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
        const rawCodeHash = await sha256Hex(rawCode);
        await db.insert(tables.loginCodes).values({
          communityId: communityA,
          userId: lockUpgradeAccountA.id,
          purpose: 'admin_issued',
          codeHash: rawCodeHash,
          createdBy: lockUpgradeAccountA.id,
          createdAt: instant.getTime(),
          expiresAt: instant.getTime() + ADMIN_ISSUED_CODE_TTL_MS,
          usedAt: null,
          supersededAt: null,
        });
        const upgradeSaltB = Buffer.from(
          crypto.getRandomValues(new Uint8Array(16))
        ).toString('base64');
        const upgradedKeyB = toHex(crypto.getRandomValues(new Uint8Array(32)));
        const upgradedVerifierB = await sha256Hex(upgradedKeyB);
        const redeemWhileUpgradingWith = (
          code: string,
          cookie: string,
          ip: string
        ) =>
          send(app, '/v2/auth/recovery/redeem', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie,
              'x-forwarded-for': ip,
            },
            body: JSON.stringify({ code }),
          });
        const upgradeLoginWith = (cookie: string, identifier: string) =>
          send(app, '/v2/auth/login', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie,
              'x-forwarded-for': '198.51.100.234',
            },
            body: JSON.stringify({
              identifier,
              derivedKey: wrappedKey,
              upgrade: {
                algorithm: ARGON2ID_ALGORITHM,
                salt: upgradeSaltB,
                params: { memoryKiB: 19 * 1024, iterations: 2, parallelism: 1 },
                derivedKey: upgradedKeyB,
              },
            }),
          });
        // A failed login leaves B's rate-limit row. Without one, the login
        // would insert it before its transaction and wait there for the
        // community (foreign key), so the session phases might not overlap.
        const failedB = await send(app, '/v2/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.235',
          },
          body: JSON.stringify({
            identifier: lockUpgradeAccountB.email,
            derivedKey: toHex(crypto.getRandomValues(new Uint8Array(32))),
          }),
        });
        assert.equal(failedB.status, 401);
        let pendingRedeem!: Promise<Response>;
        let pendingUpgrade!: Promise<Response>;
        await db.transaction(async (tx: any) => {
          await tx.execute(
            sql`select id from communities where id = ${communityA} for update`
          );
          pendingRedeem = redeemWhileUpgradingWith(
            rawCode,
            lockUpgradeCookieB,
            '198.51.100.231'
          );
          pendingUpgrade = upgradeLoginWith(
            lockUpgradeCookieA,
            lockUpgradeAccountB.email
          );
          pendingRedeem.then(ignore, ignore);
          pendingUpgrade.then(ignore, ignore);
          const blocked = await waitForBlocked(tx, 2, Date.now() + 4000);
          if (blocked < 2)
            throw new Error(
              'login-vs-redeem lock race never materialised: the redemption and the upgrade login did not both block behind the community lock'
            );
        });
        const [redeemResponse, upgradeResponse] = await Promise.all([
          pendingRedeem,
          pendingUpgrade,
        ]);
        if (redeemResponse.status !== 200) {
          assert.fail(
            `cross-user redemption versus password-upgrade login must not deadlock (got ${redeemResponse.status}: ${await redeemResponse.text()})`
          );
        }
        if (upgradeResponse.status !== 200) {
          assert.fail(
            `password-upgrade login versus cross-user redemption must not deadlock (got ${upgradeResponse.status}: ${await upgradeResponse.text()})`
          );
        }
        const newCookieA = redeemResponse.headers
          .get('set-cookie')
          ?.split(';')[0];
        const newCookieB = upgradeResponse.headers
          .get('set-cookie')
          ?.split(';')[0];
        assert.ok(
          newCookieA?.startsWith('ts_session='),
          'redeem must issue a fresh session cookie for A'
        );
        assert.ok(
          newCookieB?.startsWith('ts_session='),
          'upgrade login must issue a fresh session cookie for B'
        );
        const newHashA = await sha256Hex(
          newCookieA.slice('ts_session='.length)
        );
        const newHashB = await sha256Hex(
          newCookieB.slice('ts_session='.length)
        );
        const [upgradedRowB] = await db
          .select({
            passwordAlgorithm: tables.users.passwordAlgorithm,
            passwordVerifier: tables.users.passwordVerifier,
          })
          .from(tables.users)
          .where(eq(tables.users.id, lockUpgradeAccountB.id));
        assert.equal(
          upgradedRowB.passwordAlgorithm,
          ARGON2ID_ALGORITHM,
          'upgrade login must have traversed createSessionWithVerifier to upgrade B'
        );
        assert.equal(
          upgradedRowB.passwordVerifier,
          upgradedVerifierB,
          'upgrade login must persist B’s new Argon2id verifier'
        );
        const liveSessionsA = await db
          .select({ tokenHash: sessions.tokenHash })
          .from(sessions)
          .where(eq(sessions.userId, lockUpgradeAccountA.id));
        assert.equal(
          liveSessionsA.length,
          1,
          'A must have exactly one fresh session after redeem and cross-user revocation'
        );
        assert.equal(liveSessionsA[0].tokenHash, newHashA);
        assert.notEqual(liveSessionsA[0].tokenHash, oldHashA);
        const liveSessionsB = await db
          .select({ tokenHash: sessions.tokenHash })
          .from(sessions)
          .where(eq(sessions.userId, lockUpgradeAccountB.id));
        assert.equal(
          liveSessionsB.length,
          1,
          'B must have exactly one fresh session after upgrade login and cross-user revocation'
        );
        assert.equal(liveSessionsB[0].tokenHash, newHashB);
        assert.notEqual(liveSessionsB[0].tokenHash, oldHashB);
        const [raceCodeRow] = await db
          .select({ usedAt: tables.loginCodes.usedAt })
          .from(tables.loginCodes)
          .where(eq(tables.loginCodes.codeHash, rawCodeHash));
        assert.ok(
          raceCodeRow.usedAt !== null,
          'redeemed race LoginCode must be marked consumed'
        );
      }
      const [wrappedBefore] = await db
        .select()
        .from(tables.users)
        .where(eq(tables.users.id, wrappedAccount.id));
      const upgradeSalt = Buffer.from(
        crypto.getRandomValues(new Uint8Array(16))
      ).toString('base64');
      let pendingUpgrade!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        // The reset takes the row lock first, as in every other race case:
        // only then is the upgrade's coupled verifier write guaranteed to
        // block behind it (otherwise the upgrade may legally win).
        await tx
          .update(tables.users)
          .set({ passwordVerifier: 'reset-during-upgrade' })
          .where(eq(tables.users.id, wrappedAccount.id));
        pendingUpgrade = postLogin(
          app,
          {
            identifier: `wrapped-pg-${tag}@example.test`,
            derivedKey: wrappedKey,
            upgrade: {
              algorithm: 'client-argon2id+sha256',
              // A 16-byte base64 salt: anything less fails the verifier-salt
              // policy before any write, so the coupled verifier update would
              // never be reached and no race could ever form.
              salt: upgradeSalt,
              params: { memoryKiB: 19 * 1024, iterations: 2, parallelism: 1 },
              derivedKey: toHex(crypto.getRandomValues(new Uint8Array(32))),
            },
          },
          { 'x-forwarded-for': '198.51.100.212' }
        );
        void pendingUpgrade.then(ignore, ignore);
        // The verifier write is blocked behind the UPDATE lock while the
        // uncommitted reset changes the authority row.
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (blocked < 1)
          throw new Error(
            'wrapped-upgrade race never materialised: the login never blocked behind the reset'
          );
      });
      const upgradeResponse = await pendingUpgrade;
      assert.equal(
        upgradeResponse.status,
        401,
        'a concurrent reset must win the upgrade race'
      );
      const [wrappedAfter] = await db
        .select()
        .from(tables.users)
        .where(eq(tables.users.id, wrappedAccount.id));
      assert.equal(
        wrappedAfter.passwordVerifier,
        'reset-during-upgrade',
        'a rejected upgrade must leave the verifier row unchanged'
      );
      void wrappedBefore;
      // PostgreSQL SELECT ... FOR UPDATE race (PR #246): concurrent story
      // visibility toggle waiting behind an uncommitted visibility change must
      // observe the committed visibility and emit zero duplicate audit entries.
      const patchRaceStory = (body: unknown) =>
        send(app, `/v2/stories/${raceStory.id}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            cookie: slice7AdminCookie,
          },
          body: JSON.stringify(body),
        });
      let storyToggleDone = false;
      let pendingStoryToggle!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.stories)
          .set({ privacyLevel: 'public' })
          .where(eq(tables.stories.id, raceStory.id));
        pendingStoryToggle = patchRaceStory({ visibility: 'public' });
        void pendingStoryToggle.finally(() => {
          storyToggleDone = true;
        });
        const deadline = Date.now() + 2000;
        while (!storyToggleDone && Date.now() < deadline) {
          const blocked = await tx.execute(
            sql`select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1`
          );
          const blockedRows = Array.isArray(blocked) ? blocked : blocked.rows;
          if (blockedRows.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      });
      assert.equal((await pendingStoryToggle).status, 200);
      const storyAuditsAfterLock = await db
        .select()
        .from(tables.auditEntries)
        .where(
          and(
            eq(tables.auditEntries.communityId, communityA),
            eq(tables.auditEntries.resourceType, 'story')
          )
        )
        .orderBy(asc(tables.auditEntries.id));
      assert.equal(
        storyAuditsAfterLock.length,
        0,
        'concurrent public story toggle blocked behind committed public transition must not emit duplicate audit'
      );

      const [st1, st2] = await Promise.all([
        patchRaceStory({ visibility: 'community' }),
        patchRaceStory({ visibility: 'community' }),
      ]);
      assert.equal(st1.status, 200);
      assert.equal(st2.status, 200);
      const storyAuditsAfterBurst = await db
        .select()
        .from(tables.auditEntries)
        .where(
          and(
            eq(tables.auditEntries.communityId, communityA),
            eq(tables.auditEntries.resourceType, 'story')
          )
        )
        .orderBy(asc(tables.auditEntries.id));
      assert.deepEqual(
        storyAuditsAfterBurst.map((row: any) => row.action),
        ['story.visibility.community']
      );

      // PostgreSQL FOR SHARE target lock race (PR #246): concurrent story
      // creation referencing a place that is being restricted in another
      // transaction must wait and fail closed with 400 invalid_reference.
      const [restrictRacePlace] = await db
        .insert(tables.places)
        .values({ communityId: communityA, name: 'PG Lock Share Place' })
        .returning();
      let createStoryDone = false;
      let pendingStoryCreate!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.places)
          .set({ isRestricted: true })
          .where(eq(tables.places.id, restrictRacePlace.id));
        pendingStoryCreate = send(app, '/v2/stories', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: slice7AdminCookie,
          },
          body: JSON.stringify({
            title: 'Blocked Target Story',
            placeIds: [restrictRacePlace.id],
          }),
        });
        void pendingStoryCreate.finally(() => {
          createStoryDone = true;
        });
        const deadline = Date.now() + 2000;
        while (!createStoryDone && Date.now() < deadline) {
          const blocked = await tx.execute(
            sql`select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1`
          );
          const blockedRows = Array.isArray(blocked) ? blocked : blocked.rows;
          if (blockedRows.length > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      });
      assert.equal(
        (await pendingStoryCreate).status,
        400,
        'POST /v2/stories waiting behind FOR SHARE on a newly restricted place must reject with 400'
      );

      // PostgreSQL inline unreferenced-file delete vs concurrent attach (#140):
      // an attach that commits after the detach began must keep the files row
      // and its bytes; the detach may never cascade the new relation away.
      // The delete path takes FOR UPDATE on the candidate files row before
      // its guarded DELETE, which conflicts with the FOR KEY SHARE the attach
      // takes, so the two serialize.
      const waitForLockWaiter = async (tx: any, waitMs = 3000) => {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          const blocked = await tx.execute(
            sql`select 1 from pg_stat_activity where pid <> pg_backend_pid() and wait_event_type = 'Lock' limit 1`
          );
          const blockedRows = Array.isArray(blocked) ? blocked : blocked.rows;
          if (blockedRows.length > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      const [raceFile] = await db
        .select()
        .from(tables.files)
        .where(eq(tables.files.id, fileIds[2]));
      const raceFileKey = String(raceFile.storageKey ?? raceFile.path);
      const [detachOwner] = await db
        .insert(tables.places)
        .values({ communityId: communityA, name: 'PG File Detach Place' })
        .returning();
      const [attachOwner] = await db
        .insert(tables.places)
        .values({ communityId: communityA, name: 'PG File Attach Place' })
        .returning();
      const [detachAttachment] = await db
        .insert(tables.attachments)
        .values({
          communityId: communityA,
          fileId: fileIds[2],
          ownerType: 'place',
          ownerId: detachOwner.id,
          role: 'place_photo',
          ordinal: 0,
          createdAt: instant,
        })
        .returning();

      let fileDetachDone = false;
      let pendingFileDetach!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        // Session B: an attach that has inserted its relation but not
        // committed, exactly as POST /v2/attachments leaves the row before
        // COMMIT.
        await tx.insert(tables.attachments).values({
          communityId: communityA,
          fileId: fileIds[2],
          ownerType: 'place',
          ownerId: attachOwner.id,
          role: 'place_photo',
          ordinal: 0,
          createdAt: instant,
        });
        pendingFileDetach = send(
          app,
          `/v2/attachments/${detachAttachment.id}`,
          {
            method: 'DELETE',
            headers: { cookie: slice7AdminCookie },
          }
        );
        void pendingFileDetach.finally(() => {
          fileDetachDone = true;
        });
        await waitForLockWaiter(tx);
      });
      assert.equal(
        fileDetachDone,
        false,
        'DELETE /v2/attachments must still be waiting while the racing attach holds its row lock'
      );
      assert.equal(
        (await pendingFileDetach).status,
        204,
        'DELETE /v2/attachments must complete once the racing attach commits'
      );
      assert.equal(
        (
          await db
            .select({ id: tables.files.id })
            .from(tables.files)
            .where(eq(tables.files.id, fileIds[2]))
        ).length,
        1,
        'the files row must survive because the racing attach committed first'
      );
      const survivingAttachments = await db
        .select()
        .from(tables.attachments)
        .where(eq(tables.attachments.fileId, fileIds[2]));
      assert.equal(
        survivingAttachments.length,
        1,
        'exactly the racing attach may remain; the detach may not cascade it'
      );
      assert.equal(survivingAttachments[0].ownerId, attachOwner.id);
      assert.ok(
        !deletedStorageKeys.includes(raceFileKey),
        'the bytes of a still-referenced file must never be deleted'
      );

      // Mirror order: an uncommitted file delete must make POST
      // /v2/attachments fail closed instead of inserting a relation that the
      // delete then cascades away.
      const vanishFileId = crypto.randomUUID();
      await db.insert(tables.files).values({
        id: vanishFileId,
        filename: 'vanish.png',
        originalName: 'vanish.png',
        path: `communities/${communityA}/${vanishFileId}`,
        url: `https://ignored.invalid/${vanishFileId}`,
        mimeType: 'image/png',
        size: 3,
        communityId: communityA,
        uploadedBy: null,
        createdAt: instant,
        updatedAt: instant,
      });
      fileIds.push(vanishFileId);
      const [attachOwnerAlone] = await db
        .insert(tables.places)
        .values({ communityId: communityA, name: 'PG File Vanish Place' })
        .returning();
      let attachDone = false;
      let pendingAttach!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx.delete(tables.files).where(eq(tables.files.id, vanishFileId));
        pendingAttach = send(app, '/v2/attachments', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: slice7AdminCookie,
          },
          body: JSON.stringify({
            fileId: vanishFileId,
            ownerType: 'place',
            ownerId: attachOwnerAlone.id,
            role: 'place_photo',
          }),
        });
        void pendingAttach.finally(() => {
          attachDone = true;
        });
        await waitForLockWaiter(tx);
      });
      assert.equal(
        attachDone,
        false,
        'POST /v2/attachments must still be waiting behind the uncommitted file delete'
      );
      assert.equal(
        (await pendingAttach).status,
        404,
        'POST /v2/attachments must fail closed with 404 once the file row is gone'
      );
      assert.equal(
        (
          await db
            .select()
            .from(tables.attachments)
            .where(eq(tables.attachments.fileId, vanishFileId))
        ).length,
        0,
        'a 404 attach must leave no relation behind'
      );

      // Cross-attach deadlock (#140): two attachments of the same file to
      // each other's owner must pass through the canonical-ordered owner
      // locks in an identical order, so neither can hold one owner while
      // waiting on the other's — the previous target-then-source ordering
      // could deadlock the pair (40P01 -> 500).
      const [crossStory] = await db
        .insert(tables.stories)
        .values({
          communityId: communityA,
          title: 'Cross Attach Story',
          slug: `cross-attach-story-${tag}`,
          language: 'en',
          privacyLevel: 'editors',
          isRestricted: false,
        })
        .returning();
      const [crossPlace] = await db
        .insert(tables.places)
        .values({ communityId: communityA, name: 'Cross Attach Place' })
        .returning();
      await db.insert(tables.attachments).values([
        {
          communityId: communityA,
          fileId: fileIds[0],
          ownerType: 'story',
          ownerId: crossStory.id,
          role: 'story_media',
          ordinal: 0,
          createdAt: instant,
        },
        {
          communityId: communityA,
          fileId: fileIds[0],
          ownerType: 'place',
          ownerId: crossPlace.id,
          role: 'place_photo',
          ordinal: 0,
          createdAt: instant,
        },
      ]);
      const crossAttach = (
        ownerType: 'story' | 'place',
        ownerId: number,
        role: 'story_media' | 'place_photo'
      ) =>
        send(app, '/v2/attachments', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: slice7AdminCookie,
          },
          body: JSON.stringify({
            fileId: fileIds[0],
            ownerType,
            ownerId,
            role,
          }),
        });
      // Fire both sides of the triangle at once: under the canonical owner
      // order the loser waits for the winner and then completes. Bounded by
      // a deadline so a regression fails fast instead of hanging the gate.
      const [placeSide, storySide] = await Promise.all([
        withDeadline(
          crossAttach('place', crossPlace.id, 'place_photo'),
          10_000,
          'cross-attach place-target'
        ),
        withDeadline(
          crossAttach('story', crossStory.id, 'story_media'),
          10_000,
          'cross-attach story-target'
        ),
      ]);
      for (const [label, response] of [
        ['place-target', placeSide],
        ['story-target', storySide],
      ] as const) {
        assert.equal(
          response.status,
          201,
          `cross-attach ${label} must succeed (${await response.text()})`
        );
      }

      // Interposed relation between the pre-lock read and the files lock
      // (#140): an attach blocked on the files FOR UPDATE but already
      // holding its owner locks must not acquire an owner lock after the
      // file lock when its post-lock re-check sees a relation commit in
      // between. Taking that lock after files could deadlock against a
      // concurrent attach that holds the new owner and waits on the file
      // (40P01 -> 500).
      const interposedFileId = crypto.randomUUID();
      await db.insert(tables.files).values({
        id: interposedFileId,
        filename: 'interposed.png',
        originalName: 'interposed.png',
        path: `communities/${communityA}/${interposedFileId}`,
        url: `https://ignored.invalid/${interposedFileId}`,
        mimeType: 'image/png',
        size: 3,
        communityId: communityA,
        uploadedBy: null,
        createdAt: instant,
        updatedAt: instant,
      });
      fileIds.push(interposedFileId);
      const [interposedExistingStory] = await db
        .insert(tables.stories)
        .values({
          communityId: communityA,
          title: 'Interposed Existing Story',
          slug: `interposed-existing-${tag}`,
          language: 'en',
          privacyLevel: 'editors',
          isRestricted: false,
          createdAt: instant,
          updatedAt: instant,
        })
        .returning();
      const [interposedNewStory] = await db
        .insert(tables.stories)
        .values({
          communityId: communityA,
          title: 'Interposed New Story',
          slug: `interposed-new-${tag}`,
          language: 'en',
          privacyLevel: 'editors',
          isRestricted: false,
          createdAt: instant,
          updatedAt: instant,
        })
        .returning();
      const [interposedPlace] = await db
        .insert(tables.places)
        .values({ communityId: communityA, name: 'Interposed Place' })
        .returning();
      await db.insert(tables.attachments).values({
        communityId: communityA,
        fileId: interposedFileId,
        ownerType: 'story',
        ownerId: interposedExistingStory.id,
        role: 'story_media',
        ordinal: 0,
        createdAt: instant,
      });
      const interposedAttach = (
        ownerType: 'story' | 'place',
        ownerId: number,
        role: 'story_media' | 'place_photo'
      ) =>
        send(app, '/v2/attachments', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: slice7AdminCookie,
          },
          body: JSON.stringify({
            fileId: interposedFileId,
            ownerType,
            ownerId,
            role,
          }),
        });
      let pendingPlace!: Promise<Response>;
      let pendingStory!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        // Take the files row first: the place-target attach runs inside it,
        // reads the pre-seeded relation, takes owner locks, and then blocks
        // on the files lock — exactly the window where a relation may be
        // committed before its post-lock re-check.
        await tx
          .select({ id: tables.files.id })
          .from(tables.files)
          .where(eq(tables.files.id, interposedFileId))
          .for('update');
        pendingPlace = interposedAttach(
          'place',
          interposedPlace.id,
          'place_photo'
        );
        void pendingPlace.finally(() => {});
        await waitForLockWaiter(tx);
        // Interpose the new relation (committed only when this tx ends), and
        // race a story-target attach on the same file that holds that new
        // owner FOR UPDATE and waits on the files lock as well.
        await tx.insert(tables.attachments).values({
          communityId: communityA,
          fileId: interposedFileId,
          ownerType: 'story',
          ownerId: interposedNewStory.id,
          role: 'story_media',
          ordinal: 0,
          createdAt: instant,
        });
        pendingStory = interposedAttach(
          'story',
          interposedNewStory.id,
          'story_media'
        );
        void pendingStory.finally(() => {});
        await waitForLockWaiter(tx);
      });
      const [interposedPlaceRes, interposedStoryRes] = await Promise.all([
        withDeadline(pendingPlace, 10_000, 'interposed place-target attach'),
        withDeadline(pendingStory, 10_000, 'interposed story-target attach'),
      ]);
      for (const [label, response] of [
        ['place-target', interposedPlaceRes],
        ['story-target', interposedStoryRes],
      ] as const) {
        assert.ok(
          [201, 404].includes(response.status),
          `interposed ${label} attach must settle with 201 or 404, never 5xx (got ${
            response.status
          }: ${await response.text()})`
        );
      }

      // Deactivated community (#140): an existing-relation owner that
      // sorts before the target (place < story) must not collapse a
      // forbidden verdict into 404 — PG must answer 403 exactly as
      // D1/SQLite (and the target-first pre-fix order) do. Sessions
      // are revoked on disable, so log in fresh while disabled to reach
      // the repository.
      try {
        await updateCommunity(communityA, { isActive: false });
        const disabledAdminCookie = await login(adminEmail);
        const inactiveAttach = await send(app, '/v2/attachments', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: disabledAdminCookie,
          },
          body: JSON.stringify({
            fileId: fileIds[0],
            ownerType: 'story',
            ownerId: crossStory.id,
            role: 'story_media',
          }),
        });
        assert.equal(
          inactiveAttach.status,
          403,
          `a deactivated community must answer 403, uniformly with D1/SQLite (${await inactiveAttach.text()})`
        );
      } finally {
        await updateCommunity(communityA, { isActive: true });
      }

      // Non-target owner without authority over it (#140): a file already
      // attached as community branding or as another user's user_photo may
      // not be reused by an editor onto a story they can edit — the
      // non-target owner is not theirs to authorize, and 403 would disclose
      // the protected relation. D1/SQLite answers 404, so PG must as well.
      const editorCookie = await login(editorEmail);
      // The disabled-community case above revoked every community session, so
      // the admin signs in again before adopting the staging files.
      const reuseAdminCookie = await login(adminEmail);
      const nonTargetFiles = [crypto.randomUUID(), crypto.randomUUID()];
      for (const id of nonTargetFiles) fileIds.push(id);
      await db.insert(tables.files).values([
        {
          id: nonTargetFiles[0],
          filename: 'branding-reuse.png',
          originalName: 'branding-reuse.png',
          path: `communities/${communityA}/${nonTargetFiles[0]}`,
          url: `https://ignored.invalid/${nonTargetFiles[0]}`,
          mimeType: 'image/png',
          size: 3,
          communityId: communityA,
          uploadedBy: adminId,
          createdAt: instant,
          updatedAt: instant,
        },
        {
          id: nonTargetFiles[1],
          filename: 'user-photo-reuse.png',
          originalName: 'user-photo-reuse.png',
          path: `communities/${communityA}/${nonTargetFiles[1]}`,
          url: `https://ignored.invalid/${nonTargetFiles[1]}`,
          mimeType: 'image/png',
          size: 3,
          communityId: communityA,
          uploadedBy: adminId,
          createdAt: instant,
          updatedAt: instant,
        },
      ]);
      const brandingAttach = await send(app, '/v2/attachments', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: reuseAdminCookie,
        },
        body: JSON.stringify({
          fileId: nonTargetFiles[0],
          ownerType: 'community',
          ownerId: communityA,
          role: 'community_display_image',
        }),
      });
      assert.equal(
        brandingAttach.status,
        201,
        `the admin must be able to adopt the staging file as community branding (${await brandingAttach.text()})`
      );
      const userPhotoAttach = await send(app, '/v2/attachments', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: reuseAdminCookie,
        },
        body: JSON.stringify({
          fileId: nonTargetFiles[1],
          ownerType: 'user',
          ownerId: viewerId,
          role: 'user_photo',
        }),
      });
      assert.equal(
        userPhotoAttach.status,
        201,
        `the admin must be able to adopt the staging file as a user's user_photo (${await userPhotoAttach.text()})`
      );
      for (const [label, fileId] of [
        ['community-branding', nonTargetFiles[0]],
        ['user user_photo', nonTargetFiles[1]],
      ] as const) {
        const reuse = await send(app, '/v2/attachments', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: editorCookie,
          },
          body: JSON.stringify({
            fileId,
            ownerType: 'story',
            ownerId: crossStory.id,
            role: 'story_media',
          }),
        });
        assert.equal(
          reuse.status,
          404,
          `an editor reusing a ${label}-attached file onto a story they can edit must answer 404 (a 403 would disclose the protected relation), uniformly with D1/SQLite (${await reuse.text()})`
        );
      }
      // The target owner's verdict decides first on every dialect: a viewer
      // has no story authority, so the attach answers 403 even though the
      // file's non-target branding owner sorts before the story (#140).
      const viewerCookie = await login(viewerEmail);
      const viewerReuse = await send(app, '/v2/attachments', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: viewerCookie,
        },
        body: JSON.stringify({
          fileId: nonTargetFiles[0],
          ownerType: 'story',
          ownerId: crossStory.id,
          role: 'story_media',
        }),
      });
      assert.equal(
        viewerReuse.status,
        403,
        `a viewer attaching onto a story answers the target verdict 403 on PG as on D1/SQLite (${await viewerReuse.text()})`
      );

      // Slice 12 PG race: media-reuse authorization must be revalidated INSIDE
      // the commit transaction under the files FOR UPDATE lock. An admin
      // attaching the referenced file as another user's user_photo while the
      // editor's import commit blocks behind the file lock must fail closed
      // with 409, mark the manifest failed, clean staged bytes, and emit a
      // failure audit without creating any imported places.
      const racePngBytes = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
      ]);
      const raceUploadRes = await send(
        importApp,
        '/v2/media?filename=pg-race-reuse.png',
        {
          method: 'POST',
          headers: {
            cookie: editorCookie,
            'content-type': 'image/png',
            'content-length': String(racePngBytes.byteLength),
            'x-content-sha256': createHash('sha256')
              .update(racePngBytes)
              .digest('hex'),
          },
          body: racePngBytes,
        }
      );
      assert.equal(
        raceUploadRes.status,
        201,
        `editor media upload for PG import race must succeed (${await raceUploadRes.clone().text()})`
      );
      const raceFileId = (
        (await raceUploadRes.json()) as { data: { id: string } }
      ).data.id;
      fileIds.push(raceFileId);

      const racePreviewForm = buildImportMultipart({
        kind: 'places',
        csvFilename: 'pg-reuse-race.csv',
        csvText: `name,photo\nPG Reuse Race One,${raceFileId}\nPG Reuse Race Two,staged-pg-race.png\n`,
        mediaParts: [
          {
            filename: 'staged-pg-race.png',
            contentType: 'image/png',
            bytes: racePngBytes,
          },
        ],
      });
      const racePreviewRes = await send(importApp, '/v2/imports/preview', {
        method: 'POST',
        headers: {
          cookie: editorCookie,
          'content-type': racePreviewForm.contentType,
        },
        body: racePreviewForm.body,
      });
      assert.equal(
        racePreviewRes.status,
        201,
        `PG reuse-race preview must succeed (${await racePreviewRes.clone().text()})`
      );
      const raceManifestId = (
        (await racePreviewRes.json()) as { data: { id: number } }
      ).data.id;
      const [raceManifestRow] = await db
        .select()
        .from(tables.importManifests)
        .where(eq(tables.importManifests.id, raceManifestId));
      const raceStagedId = (raceManifestRow!.stagedFileIds as string[])[0]!;
      const [raceStagedRow] = await db
        .select()
        .from(tables.files)
        .where(eq(tables.files.id, raceStagedId));
      const [raceSourceRow] = await db
        .select()
        .from(tables.files)
        .where(eq(tables.files.id, raceManifestRow!.sourceFileId));
      const raceStagedKey = String(
        raceStagedRow!.storageKey ?? raceStagedRow!.path
      );
      const raceSourceKey = String(
        raceSourceRow!.storageKey ?? raceSourceRow!.path
      );

      let pendingRaceCommit!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .select({ id: tables.files.id })
          .from(tables.files)
          .where(eq(tables.files.id, raceFileId))
          .for('update');
        await tx.insert(tables.attachments).values({
          communityId: communityA,
          fileId: raceFileId,
          ownerType: 'user',
          ownerId: viewerId,
          role: 'user_photo',
          ordinal: 0,
          createdAt: instant,
        });
        pendingRaceCommit = send(
          importApp,
          `/v2/imports/${raceManifestId}/commit`,
          {
            method: 'POST',
            headers: { cookie: editorCookie },
          }
        );
        void pendingRaceCommit.then(ignore, ignore);
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (blocked < 1) {
          throw new Error(
            'import media-reuse race never materialised: commit did not block behind files lock'
          );
        }
      });

      const raceCommitRes = await withDeadline(
        pendingRaceCommit,
        10_000,
        'pg import media-reuse race commit'
      );
      assert.equal(
        raceCommitRes.status,
        409,
        `import commit racing user_photo attachment must fail closed with 409 (${await raceCommitRes.clone().text()})`
      );
      const raceCommitBody = (await raceCommitRes.json()) as { code?: string };
      assert.equal(raceCommitBody.code, 'import_commit_failed');

      const [raceManifestAfter] = await db
        .select()
        .from(tables.importManifests)
        .where(eq(tables.importManifests.id, raceManifestId));
      assert.equal(raceManifestAfter?.status, 'failed');
      assert.equal(
        (
          await db
            .select({ id: tables.files.id })
            .from(tables.files)
            .where(eq(tables.files.id, raceStagedId))
        ).length,
        0
      );
      assert.equal(importStorageMap.has(raceStagedKey), false);
      assert.equal(importStorageMap.has(raceSourceKey), false);
      assert.deepEqual(
        (raceManifestAfter?.normalizedRows as { rows?: unknown[] })?.rows,
        []
      );
      assert.equal(
        (
          await db
            .select({ id: tables.places.id })
            .from(tables.places)
            .where(
              and(
                eq(tables.places.communityId, communityA),
                like(tables.places.name, 'PG Reuse Race %')
              )
            )
        ).length,
        0
      );
      const raceFileAtts = await db
        .select()
        .from(tables.attachments)
        .where(eq(tables.attachments.fileId, raceFileId));
      assert.equal(raceFileAtts.length, 1);
      assert.equal(raceFileAtts[0]!.ownerType, 'user');
      assert.equal(raceFileAtts[0]!.ownerId, viewerId);
      const raceFailAudits = (
        await db
          .select()
          .from(tables.auditEntries)
          .where(
            and(
              eq(tables.auditEntries.communityId, communityA),
              eq(tables.auditEntries.action, 'import.commit'),
              eq(tables.auditEntries.outcome, 'failed')
            )
          )
      ).filter((row: any) =>
        JSON.stringify(row.resourceIds).includes(String(raceManifestId))
      );
      assert.equal(raceFailAudits.length, 1);
    }

    // Slice 14-A (/v2/admin/communities + claim-tokens) dual-backend contract
    // on both SQLite and PostgreSQL (#188, SPEC-V2 §6.2, §6.8, §7).
    const saNullEmail = `sa-null-${tag}@example.test`;
    const [saNullRow] = await db
      .insert(tables.users)
      .values({
        ...userDefaults,
        email: saNullEmail,
        username: `sa_null_${tag.slice(0, 12)}`,
        ...{
          emailNormalized: saNullEmail.toLowerCase(),
          usernameNormalized: `sa_null_${tag.slice(0, 12)}`.toLowerCase(),
        },
        role: 'super_admin',
        communityId: null,
      })
      .returning();
    userIds.push(saNullRow.id);
    const saNullCookie = await login(saNullEmail);
    const legacySaCookie = await login(systemEmail);
    const adminViewerCookie = await login(viewerEmail);
    const adminCommAdminCookie = await login(adminEmail);

    // Community roles and malformed non-null super_admin are refused with 403.
    for (const badCookie of [
      adminViewerCookie,
      adminCommAdminCookie,
      legacySaCookie,
    ]) {
      await status(
        send(app, '/v2/admin/communities', { headers: { cookie: badCookie } }),
        403,
        'non-null-super_admin caller must receive 403 on GET /v2/admin/communities'
      );
      await status(
        send(app, '/v2/admin/communities', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: badCookie },
          body: JSON.stringify({ slug: `denied-${tag}` }),
        }),
        403,
        'non-null-super_admin caller must receive 403 on POST /v2/admin/communities'
      );
    }

    // Provision operational community; reject descriptive fields with 400.
    await status(
      send(app, '/v2/admin/communities', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({
          slug: `bad-desc-${tag}`,
          name: 'Descriptive Name Forbidden',
        }),
      }),
      400
    );

    const provSlug = `contract-prov-${tag}`;
    const [provResA, provResB] = await Promise.all([
      send(app, '/v2/admin/communities', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ slug: provSlug }),
      }),
      send(app, '/v2/admin/communities', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ slug: provSlug }),
      }),
    ]);
    assert.deepEqual(
      [provResA.status, provResB.status].sort((a, b) => a - b),
      [201, 409],
      'concurrent same-slug provision must yield one 201 and one 409'
    );
    const provBody = (await (
      provResA.status === 201 ? provResA : provResB
    ).json()) as {
      data: {
        id: number;
        slug: string;
        status: string;
        claimStatus: string;
      };
    };
    const provCommId = provBody.data.id;
    communityIds.push(provCommId);
    assert.equal(provBody.data.slug, provSlug);
    assert.equal(provBody.data.status, 'active');
    assert.equal(provBody.data.claimStatus, 'unclaimed');

    // Operational list never leaks descriptive columns and reflects claimStatus.
    const listBeforeToken = (await (
      await send(app, `/v2/admin/communities?limit=100&offset=0`, {
        headers: { cookie: saNullCookie },
      })
    ).json()) as { data: Array<Record<string, unknown>> };
    const listedBefore = listBeforeToken.data.find((c) => c.id === provCommId);
    assert.ok(listedBefore);
    assert.equal(listedBefore.claimStatus, 'unclaimed');
    assert.equal('name' in listedBefore, false);
    assert.equal('description' in listedBefore, false);
    assert.equal('visibility' in listedBefore, false);

    // Issue + reissue ClaimToken, verify claim_pending, then claim and verify
    // subsequent issuance returns 409.
    const issue1Res = await send(
      app,
      `/v2/admin/communities/${provCommId}/claim-tokens`,
      {
        method: 'POST',
        headers: { cookie: saNullCookie },
      }
    );
    assert.equal(issue1Res.status, 201);
    const issue1Data = (
      (await issue1Res.json()) as { data: { id: number; token: string } }
    ).data;
    const tok1Id = issue1Data.id;
    const tok1 = issue1Data.token;

    const issue2Res = await send(
      app,
      `/v2/admin/communities/${provCommId}/claim-tokens`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ ttlSeconds: 3600 }),
      }
    );
    assert.equal(issue2Res.status, 201);
    const issue2Data = (
      (await issue2Res.json()) as { data: { id: number; token: string } }
    ).data;
    const tok2Id = issue2Data.id;
    const tok2 = issue2Data.token;

    const listPending = (await (
      await send(app, `/v2/admin/communities?limit=100&offset=0`, {
        headers: { cookie: saNullCookie },
      })
    ).json()) as { data: Array<Record<string, unknown>> };
    assert.equal(
      listPending.data.find((c) => c.id === provCommId)?.claimStatus,
      'claim_pending'
    );

    // Superseded token 1 fails claim; token 2 succeeds.
    const claimKey = makeDerivedKey();
    await status(
      send(app, '/v2/bootstrap/claim', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.240',
        },
        body: JSON.stringify({
          token: tok1,
          username: `superseded_${tag.slice(0, 8)}`,
          email: `superseded-${tag}@example.test`,
          password: {
            algorithm: ARGON2ID_ALGORITHM,
            salt: stretchedSalt,
            params: JSON.parse(ARGON2ID_PARAMS_JSON),
            derivedKey: claimKey,
          },
        }),
      }),
      401
    );
    const claimOkRes = await send(app, '/v2/bootstrap/claim', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.241',
      },
      body: JSON.stringify({
        token: tok2,
        username: `claimed_${tag.slice(0, 8)}`,
        email: `claimed-${tag}@example.test`,
        password: {
          algorithm: ARGON2ID_ALGORITHM,
          salt: stretchedSalt,
          params: JSON.parse(ARGON2ID_PARAMS_JSON),
          derivedKey: claimKey,
        },
      }),
    });
    assert.equal(claimOkRes.status, 201);
    const claimedPayload = (await claimOkRes.json()) as {
      data: { user: { id: number } };
    };
    userIds.push(claimedPayload.data.user.id);

    // Claimed community shows claimStatus='claimed' and refuses new tokens.
    const listClaimed = (await (
      await send(app, `/v2/admin/communities?limit=100&offset=0`, {
        headers: { cookie: saNullCookie },
      })
    ).json()) as { data: Array<Record<string, unknown>> };
    assert.equal(
      listClaimed.data.find((c) => c.id === provCommId)?.claimStatus,
      'claimed'
    );
    await status(
      send(app, `/v2/admin/communities/${provCommId}/claim-tokens`, {
        method: 'POST',
        headers: { cookie: saNullCookie },
      }),
      409
    );
    const failedIssueAudits = (
      await db
        .select()
        .from(tables.auditEntries)
        .where(eq(tables.auditEntries.communityId, provCommId))
    ).filter(
      (e: { action: string; outcome: string }) =>
        e.action === 'claim_token.issue' && e.outcome === 'failure'
    );
    assert.equal(failedIssueAudits.length, 1);
    assert.equal(failedIssueAudits[0]?.resourceType, 'claim_token');
    assert.deepEqual(failedIssueAudits[0]?.resourceIds, []);

    if (dialectOf(database) === 'postgresql') {
      // PG race 1: lock interposition — issueClaimToken waiting behind an
      // uncommitted user insert on communities FOR UPDATE must return 409
      // after the transaction commits.
      const raceRes = await send(app, '/v2/admin/communities', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ slug: `pg-claim-race-${tag}` }),
      });
      assert.equal(raceRes.status, 201);
      const raceCommId = ((await raceRes.json()) as { data: { id: number } })
        .data.id;
      communityIds.push(raceCommId);
      let pendingIssue!: Promise<Response>;
      await db.transaction(async (tx: any) => {
        await tx
          .select({ id: tables.communities.id })
          .from(tables.communities)
          .where(eq(tables.communities.id, raceCommId))
          .for('update');
        const [insertedRaceUser] = await tx
          .insert(tables.users)
          .values({
            ...userDefaults,
            email: `race-claim-user-${tag}@example.test`,
            username: `race_cu_${tag.slice(0, 8)}`,
            emailNormalized: `race-claim-user-${tag}@example.test`,
            usernameNormalized: `race_cu_${tag.slice(0, 8)}`,
            role: 'admin',
            communityId: raceCommId,
          })
          .returning({ id: tables.users.id });
        userIds.push(insertedRaceUser.id);
        pendingIssue = send(
          app,
          `/v2/admin/communities/${raceCommId}/claim-tokens`,
          {
            method: 'POST',
            headers: { cookie: saNullCookie },
          }
        );
        void pendingIssue.then(ignore, ignore);
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        if (blocked < 1)
          throw new Error(
            'admin claim-token race never materialised: issue never blocked on communities FOR UPDATE'
          );
      });
      assert.equal(
        (await pendingIssue).status,
        409,
        'blocked claim-token issuance behind committed admin creation must return 409'
      );

      // PG race 2: parallel contention between POST /v2/bootstrap/claim and
      // POST /v2/admin/communities/:id/claim-tokens must serialize without
      // deadlock (either claim wins [201, 409] or reissue wins [401, 201]).
      const raceRes2 = await send(app, '/v2/admin/communities', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ slug: `pg-claim-par-${tag}` }),
      });
      assert.equal(raceRes2.status, 201);
      const raceComm2Id = ((await raceRes2.json()) as { data: { id: number } })
        .data.id;
      communityIds.push(raceComm2Id);
      const preTokRes = await send(
        app,
        `/v2/admin/communities/${raceComm2Id}/claim-tokens`,
        {
          method: 'POST',
          headers: { cookie: saNullCookie },
        }
      );
      assert.equal(preTokRes.status, 201);
      const preTok = ((await preTokRes.json()) as { data: { token: string } })
        .data.token;
      const [parClaimRes, parIssueRes] = await Promise.all([
        send(app, '/v2/bootstrap/claim', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.242',
          },
          body: JSON.stringify({
            token: preTok,
            username: `par_claim_${tag.slice(0, 8)}`,
            email: `par-claim-${tag}@example.test`,
            password: {
              algorithm: ARGON2ID_ALGORITHM,
              salt: stretchedSalt,
              params: JSON.parse(ARGON2ID_PARAMS_JSON),
              derivedKey: makeDerivedKey(),
            },
          }),
        }),
        send(app, `/v2/admin/communities/${raceComm2Id}/claim-tokens`, {
          method: 'POST',
          headers: { cookie: saNullCookie },
        }),
      ]);
      if (parClaimRes.status === 201) {
        const parClaimJson = (await parClaimRes.json()) as {
          data: { user: { id: number } };
        };
        userIds.push(parClaimJson.data.user.id);
        assert.equal(
          parIssueRes.status,
          409,
          'if parallel claim succeeded first, reissue must refuse with 409'
        );
      } else {
        assert.equal(parClaimRes.status, 401);
        assert.equal(parIssueRes.status, 201);
      }
    }

    // Slice 14-B (/v2/admin/communities/:id/status, DELETE, /v2/admin/audit-entries)
    // dual-backend contract on both SQLite and PostgreSQL (#188, SPEC-V2 §6.2, §6.8, §7).
    const claimedUserLoginRes = await send(app, '/v2/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.243',
      },
      body: JSON.stringify({
        identifier: `claimed-${tag}@example.test`,
        communitySlug: provSlug,
        derivedKey: claimKey,
      }),
    });
    assert.equal(claimedUserLoginRes.status, 200);
    const claimedAdminCookie = claimedUserLoginRes.headers
      .get('set-cookie')!
      .split(';')[0]!;

    // Disabling purges target community sessions while leaving super_admin & community A intact.
    const disableRes = await send(
      app,
      `/v2/admin/communities/${provCommId}/status`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ status: 'disabled' }),
      }
    );
    assert.equal(disableRes.status, 200);
    const disableJson = (await disableRes.json()) as {
      data: Record<string, unknown>;
    };
    assert.equal(disableJson.data.status, 'disabled');
    assert.equal('name' in disableJson.data, false);
    assert.equal('description' in disableJson.data, false);
    await status(me(claimedAdminCookie), 401);
    await status(me(saNullCookie), 200);
    await status(me(adminCommAdminCookie), 200);

    // Disabled own-admin can re-login for sovereignty surface, and idempotent disable purges it too.
    const disabledAdminRelogin = await send(app, '/v2/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.244',
      },
      body: JSON.stringify({
        identifier: `claimed-${tag}@example.test`,
        communitySlug: provSlug,
        derivedKey: claimKey,
      }),
    });
    assert.equal(disabledAdminRelogin.status, 200);
    const disabledAdminReloginCookie = disabledAdminRelogin.headers
      .get('set-cookie')!
      .split(';')[0]!;
    await status(me(disabledAdminReloginCookie), 200);
    await status(
      send(app, `/v2/admin/communities/${provCommId}/status`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ status: 'disabled' }),
      }),
      200
    );
    await status(me(disabledAdminReloginCookie), 401);

    // Restore active + refuse deprovision on claimed community (409).
    await status(
      send(app, `/v2/admin/communities/${provCommId}/status`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ status: 'active' }),
      }),
      200
    );
    await status(
      send(app, `/v2/admin/communities/${provCommId}`, {
        method: 'DELETE',
        headers: { cookie: saNullCookie },
      }),
      409
    );

    // Provision -> issue claim token -> failed claim (creates pre-claim audit + claim throttle) -> deprovision (204) -> reprovision same slug.
    const deprovSlug = `contract-deprov-${tag}`;
    const deprovCreateRes = await send(app, '/v2/admin/communities', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: saNullCookie },
      body: JSON.stringify({ slug: deprovSlug }),
    });
    assert.equal(deprovCreateRes.status, 201);
    const deprovId = (
      (await deprovCreateRes.json()) as { data: { id: number } }
    ).data.id;
    communityIds.push(deprovId);
    const deprovTokRes = await send(
      app,
      `/v2/admin/communities/${deprovId}/claim-tokens`,
      { method: 'POST', headers: { cookie: saNullCookie } }
    );
    assert.equal(deprovTokRes.status, 201);
    const deprovTokData = (
      (await deprovTokRes.json()) as { data: { id: number; token: string } }
    ).data;
    const deprovTokId = deprovTokData.id;
    const deprovTok = deprovTokData.token;
    await status(
      send(app, '/v2/bootstrap/claim', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.245',
          'user-agent': 'ContractLeakedProbe/1.0',
        },
        body: JSON.stringify({
          token: deprovTok,
          username: `sa_null_${tag.slice(0, 12)}`,
          email: `deprov-fail-${tag}@example.test`,
          password: {
            algorithm: ARGON2ID_ALGORITHM,
            salt: stretchedSalt,
            params: JSON.parse(ARGON2ID_PARAMS_JSON),
            derivedKey: makeDerivedKey(),
          },
        }),
      }),
      401
    );
    const preDeprovisionAudits = await db
      .select()
      .from(tables.auditEntries)
      .where(eq(tables.auditEntries.communityId, deprovId));
    await status(
      send(app, `/v2/admin/communities/${deprovId}`, {
        method: 'DELETE',
        headers: { cookie: saNullCookie },
      }),
      204
    );
    const [tombstone] = await db
      .select()
      .from(tables.communities)
      .where(eq(tables.communities.id, deprovId));
    assert.equal(tombstone.isActive, false);
    assert.ok(tombstone.deprovisionedAt > 0);
    assert.equal(tombstone.slug, `deprovisioned-${deprovId}`);
    assert.deepEqual(
      await db
        .select()
        .from(tables.auditEntries)
        .where(eq(tables.auditEntries.communityId, deprovId)),
      preDeprovisionAudits
    );
    const [deadToken] = await db
      .select()
      .from(tables.claimTokens)
      .where(eq(tables.claimTokens.id, deprovTokId));
    assert.ok(deadToken.supersededAt > 0);
    for (const [method, suffix, body] of [
      ['DELETE', '', undefined],
      ['PATCH', '/status', { status: 'active' }],
      ['POST', '/claim-tokens', undefined],
    ] as const) {
      await status(
        send(app, `/v2/admin/communities/${deprovId}${suffix}`, {
          method,
          headers: {
            cookie: saNullCookie,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        409
      );
    }
    const reprovRes = await send(app, '/v2/admin/communities', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: saNullCookie },
      body: JSON.stringify({ slug: deprovSlug }),
    });
    assert.equal(reprovRes.status, 201);
    const reprovId = ((await reprovRes.json()) as { data: { id: number } }).data
      .id;
    communityIds.push(reprovId);

    // System audit read: only communityId===null entries, zero live-community claim_token leaks,
    // excludes tombstoned community claim entries, 400 on ?communityId=...
    await status(
      send(app, `/v2/admin/audit-entries?communityId=${provCommId}`, {
        headers: { cookie: saNullCookie },
      }),
      400
    );
    const sysAuditRes = await send(
      app,
      '/v2/admin/audit-entries?limit=100&offset=0',
      { headers: { cookie: saNullCookie } }
    );
    assert.equal(sysAuditRes.status, 200);
    const sysAuditBody = (await sysAuditRes.json()) as {
      data: Array<{
        communityId: unknown;
        action: string;
        outcome: string;
        resourceIds: Array<number | string>;
        ipAddress: string | null;
        userAgent: string | null;
      }>;
    };
    assert.ok(
      sysAuditBody.data.every((row) => row.communityId === null),
      'GET /v2/admin/audit-entries must return only communityId=null rows'
    );
    assert.equal(
      sysAuditBody.data.some(
        (row) =>
          row.action === 'claim_token.consume' && row.outcome === 'success'
      ),
      false,
      'successful community claim_token.consume must never leak into system audit read'
    );
    assert.equal(
      sysAuditBody.data.some(
        (row) =>
          row.action.startsWith('claim_token.') &&
          (row.resourceIds.includes(tok1Id) || row.resourceIds.includes(tok2Id))
      ),
      false,
      'live community claim_token entries must never leak into system audit read'
    );
    assert.equal(
      sysAuditBody.data.some(
        (row) =>
          row.action.startsWith('claim_token.') &&
          row.resourceIds.includes(deprovTokId)
      ),
      false,
      'tombstoned community claim audits must stay community-scoped'
    );
    for (const expectedAction of [
      'system.community.provision',
      'system.community.status.disabled',
      'system.community.status.active',
      'system.community.deprovision',
    ]) {
      assert.ok(
        sysAuditBody.data.some((row) => row.action === expectedAction),
        `expected ${expectedAction} in system audit read`
      );
    }

    if (dialectOf(database) === 'postgresql') {
      // PG race 3: parallel contention between POST /v2/bootstrap/claim and
      // DELETE /v2/admin/communities/:id must serialize cleanly without deadlock
      // or 500: either claim wins [201, 409] or deprovision wins [401, 204].
      const raceRes3 = await send(app, '/v2/admin/communities', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ slug: `pg-deprov-race-${tag}` }),
      });
      assert.equal(raceRes3.status, 201);
      const raceComm3Id = ((await raceRes3.json()) as { data: { id: number } })
        .data.id;
      const raceTokRes3 = await send(
        app,
        `/v2/admin/communities/${raceComm3Id}/claim-tokens`,
        { method: 'POST', headers: { cookie: saNullCookie } }
      );
      assert.equal(raceTokRes3.status, 201);
      const raceTok3 = (
        (await raceTokRes3.json()) as { data: { token: string } }
      ).data.token;
      communityIds.push(raceComm3Id);
      let pendingRace!: Promise<Response[]>;
      await db.transaction(async (tx: any) => {
        await tx
          .select({ id: tables.communities.id })
          .from(tables.communities)
          .where(eq(tables.communities.id, raceComm3Id))
          .for('update');
        pendingRace = Promise.all([
          send(app, '/v2/bootstrap/claim', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': '198.51.100.246',
            },
            body: JSON.stringify({
              token: raceTok3,
              username: `par_dep_${tag.slice(0, 8)}`,
              email: `par-deprov-${tag}@example.test`,
              password: {
                algorithm: ARGON2ID_ALGORITHM,
                salt: stretchedSalt,
                params: JSON.parse(ARGON2ID_PARAMS_JSON),
                derivedKey: makeDerivedKey(),
              },
            }),
          }),
          send(app, `/v2/admin/communities/${raceComm3Id}`, {
            method: 'DELETE',
            headers: { cookie: saNullCookie },
          }),
        ]);
        void pendingRace.then(ignore, ignore);
        assert.ok(
          (await waitForBlocked(tx, 2, Date.now() + 4000)) >= 2,
          'claim/deprovision race must block both contenders on community lock'
        );
      });
      const [claimRaceRes, deprovRaceRes] = await withDeadline(
        pendingRace,
        10000,
        'claim/deprovision contention'
      );
      if (claimRaceRes.status === 201) {
        const claimRaceJson = (await claimRaceRes.json()) as {
          data: { user: { id: number } };
        };
        userIds.push(claimRaceJson.data.user.id);
        assert.equal(
          deprovRaceRes.status,
          409,
          'if claim won the race, deprovision must refuse with 409'
        );
      } else {
        assert.equal(claimRaceRes.status, 401);
        assert.equal(deprovRaceRes.status, 204);
      }
    }

    // Slice 14 disabling supersedes outstanding claim tokens and hides claim_pending (SQLite + PostgreSQL):
    const disClaimCommRes = await send(app, '/v2/admin/communities', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: saNullCookie },
      body: JSON.stringify({ slug: `disable-claim-${tag}` }),
    });
    assert.equal(disClaimCommRes.status, 201);
    const disClaimCommId = (
      (await disClaimCommRes.json()) as { data: { id: number } }
    ).data.id;
    const disTok1Res = await send(
      app,
      `/v2/admin/communities/${disClaimCommId}/claim-tokens`,
      { method: 'POST', headers: { cookie: saNullCookie } }
    );
    assert.equal(disTok1Res.status, 201);
    const disTok1 = ((await disTok1Res.json()) as { data: { token: string } })
      .data.token;

    const disPendingList = (await (
      await send(app, '/v2/admin/communities?limit=100&offset=0', {
        headers: { cookie: saNullCookie },
      })
    ).json()) as { data: Array<{ id: number; claimStatus: string }> };
    assert.equal(
      disPendingList.data.find((c) => c.id === disClaimCommId)?.claimStatus,
      'claim_pending'
    );

    const disToggleRes = await send(
      app,
      `/v2/admin/communities/${disClaimCommId}/status`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ status: 'disabled' }),
      }
    );
    assert.equal(disToggleRes.status, 200);
    assert.equal(
      ((await disToggleRes.json()) as { data: { claimStatus: string } }).data
        .claimStatus,
      'unclaimed'
    );
    const disListAfterDisable = (await (
      await send(app, '/v2/admin/communities?limit=100&offset=0', {
        headers: { cookie: saNullCookie },
      })
    ).json()) as { data: Array<{ id: number; claimStatus: string }> };
    assert.equal(
      disListAfterDisable.data.find((c) => c.id === disClaimCommId)
        ?.claimStatus,
      'unclaimed'
    );

    const reEnableRes = await send(
      app,
      `/v2/admin/communities/${disClaimCommId}/status`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({ status: 'active' }),
      }
    );
    assert.equal(reEnableRes.status, 200);
    assert.equal(
      ((await reEnableRes.json()) as { data: { claimStatus: string } }).data
        .claimStatus,
      'unclaimed'
    );

    // Re-enabling must never revive the superseded pre-disable token.
    await status(
      send(app, '/v2/bootstrap/claim', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.220',
        },
        body: JSON.stringify({
          token: disTok1,
          username: `dis_revive_${tag.slice(0, 8)}`,
          email: `dis-revive-${tag}@example.test`,
          password: {
            algorithm: ARGON2ID_ALGORITHM,
            salt: stretchedSalt,
            params: JSON.parse(ARGON2ID_PARAMS_JSON),
            derivedKey: makeDerivedKey(),
          },
        }),
      }),
      401
    );

    const disTok2Res = await send(
      app,
      `/v2/admin/communities/${disClaimCommId}/claim-tokens`,
      { method: 'POST', headers: { cookie: saNullCookie } }
    );
    assert.equal(disTok2Res.status, 201);
    const disListReissued = (await (
      await send(app, '/v2/admin/communities?limit=100&offset=0', {
        headers: { cookie: saNullCookie },
      })
    ).json()) as { data: Array<{ id: number; claimStatus: string }> };
    assert.equal(
      disListReissued.data.find((c) => c.id === disClaimCommId)?.claimStatus,
      'claim_pending'
    );
    await status(
      send(app, `/v2/admin/communities/${disClaimCommId}`, {
        method: 'DELETE',
        headers: { cookie: saNullCookie },
      }),
      204
    );

    // Slice 14 descriptive community-row content guard (SQLite + PostgreSQL):
    // a community holding any non-default descriptive/publication/legacy field
    // on the communities row itself with zero child rows and zero admins must
    // report claimStatus='orphaned' and refuse claim-token issuance (409),
    // claim (401), and deprovision (409) without leaking the descriptive value.
    const descriptiveRowCases: Array<
      [string, Record<string, unknown>, string]
    > = [
      ['name', { name: `Custom Name ${tag}` }, `Custom Name ${tag}`],
      ['locale', { locale: 'pt-BR' }, ''],
      [
        'description',
        { description: `<p>Private descriptive note ${tag}</p>` },
        `Private descriptive note ${tag}`,
      ],
      [
        'descriptionPlain',
        { descriptionPlain: `Plain descriptive note ${tag}` },
        `Plain descriptive note ${tag}`,
      ],
      ['country', { country: 'BR' }, ''],
      [
        'culturalSettings',
        { culturalSettings: `{"note":"${tag}"}` },
        `{"note":"${tag}"}`,
      ],
      ['publicStories', { publicStories: true }, ''],
      ['beta', { beta: true }, ''],
    ];
    for (let i = 0; i < descriptiveRowCases.length; i += 1) {
      const [label, patch, secretText] = descriptiveRowCases[i]!;
      const descCommRes = await send(app, '/v2/admin/communities', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: saNullCookie },
        body: JSON.stringify({
          slug: `desc-guard-${label.toLowerCase()}-${tag.slice(0, 8)}`,
        }),
      });
      assert.equal(descCommRes.status, 201);
      const descCommId = (
        (await descCommRes.json()) as { data: { id: number } }
      ).data.id;
      communityIds.push(descCommId);

      // Issue a valid claim token BEFORE the community acquires descriptive fields
      const preDescTokRes = await send(
        app,
        `/v2/admin/communities/${descCommId}/claim-tokens`,
        { method: 'POST', headers: { cookie: saNullCookie } }
      );
      assert.equal(preDescTokRes.status, 201);
      const preDescTok = (
        (await preDescTokRes.json()) as { data: { token: string } }
      ).data.token;

      await db
        .update(tables.communities)
        .set(patch)
        .where(eq(tables.communities.id, descCommId));

      const descListRes = await send(
        app,
        '/v2/admin/communities?limit=100&offset=0',
        { headers: { cookie: saNullCookie } }
      );
      assert.equal(descListRes.status, 200);
      const descListText = await descListRes.text();
      if (secretText.length > 0) {
        assert.equal(descListText.includes(secretText), false);
      }
      const descListJson = JSON.parse(descListText) as {
        data: Array<{ id: number; claimStatus: string }>;
      };
      assert.equal(
        descListJson.data.find((c) => c.id === descCommId)?.claimStatus,
        'orphaned',
        `expected claimStatus='orphaned' for ${label}`
      );

      await status(
        send(app, `/v2/admin/communities/${descCommId}/claim-tokens`, {
          method: 'POST',
          headers: { cookie: saNullCookie },
        }),
        409,
        `expected 409 on claim-token issuance for ${label}`
      );

      await status(
        send(app, '/v2/bootstrap/claim', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `198.51.100.${247 + i}`,
          },
          body: JSON.stringify({
            token: preDescTok,
            username: `desc_guard_${i}_${tag.slice(0, 6)}`,
            email: `desc-guard-${i}-${tag}@example.test`,
            password: {
              algorithm: ARGON2ID_ALGORITHM,
              salt: stretchedSalt,
              params: JSON.parse(ARGON2ID_PARAMS_JSON),
              derivedKey: makeDerivedKey(),
            },
          }),
        }),
        401,
        `expected 401 on claim for ${label}`
      );
      assert.equal(
        (
          await db
            .select({ id: tables.users.id })
            .from(tables.users)
            .where(eq(tables.users.communityId, descCommId))
        ).length,
        0,
        `rejected claim for ${label} must create zero users`
      );

      await status(
        send(app, `/v2/admin/communities/${descCommId}`, {
          method: 'DELETE',
          headers: { cookie: saNullCookie },
        }),
        409,
        `expected 409 on deprovision for ${label}`
      );
      assert.equal(
        (
          await db
            .select({ id: tables.communities.id })
            .from(tables.communities)
            .where(eq(tables.communities.id, descCommId))
        ).length,
        1,
        `rejected deprovision for ${label} must preserve community row`
      );
    }

    // Legacy/seeded content-bearing community with zero admins must report
    // claimStatus='orphaned' and refuse claim-token issuance and deprovision.
    const orphanStoryCommRes = await send(app, '/v2/admin/communities', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: saNullCookie },
      body: JSON.stringify({ slug: `orphan-story-${tag}` }),
    });
    assert.equal(orphanStoryCommRes.status, 201);
    const orphanStoryCommId = (
      (await orphanStoryCommRes.json()) as { data: { id: number } }
    ).data.id;
    communityIds.push(orphanStoryCommId);
    await db.insert(tables.stories).values({
      communityId: orphanStoryCommId,
      title: `Orphaned Story ${tag}`,
      slug: `orphan-story-${tag}`,
      language: 'en',
      privacyLevel: 'editors',
      isRestricted: false,
      createdAt: instant,
      updatedAt: instant,
    });
    const orphanListJson = (await (
      await send(app, '/v2/admin/communities?limit=100&offset=0', {
        headers: { cookie: saNullCookie },
      })
    ).json()) as { data: Array<{ id: number; claimStatus: string }> };
    assert.equal(
      orphanListJson.data.find((c) => c.id === orphanStoryCommId)?.claimStatus,
      'orphaned'
    );
    await status(
      send(app, `/v2/admin/communities/${orphanStoryCommId}/claim-tokens`, {
        method: 'POST',
        headers: { cookie: saNullCookie },
      }),
      409
    );
    await status(
      send(app, `/v2/admin/communities/${orphanStoryCommId}`, {
        method: 'DELETE',
        headers: { cookie: saNullCookie },
      }),
      409
    );
    // Slice 12 bounded CSV import: 5,000-row places and 5,000-row stories
    // commits must chunk multi-row inserts below the driver parameter limits
    // on both SQLite (32,766) and PostgreSQL (65,534; 5,000 stories = 80,000).
    const importEditorCookie = await login(editorEmail);
    const bulkPlacesCsv =
      'name,region\n' +
      Array.from(
        { length: 5_000 },
        (_, i) => `Contract5k Place ${i + 1},Contract5kRegion`
      ).join('\n') +
      '\n';
    const bulkPlacesForm = buildImportMultipart({
      kind: 'places',
      csvFilename: 'contract-5k-places.csv',
      csvText: bulkPlacesCsv,
    });
    const bulkPlacesPreviewRes = await send(importApp, '/v2/imports/preview', {
      method: 'POST',
      headers: {
        cookie: importEditorCookie,
        'content-type': bulkPlacesForm.contentType,
      },
      body: bulkPlacesForm.body,
    });
    assert.equal(
      bulkPlacesPreviewRes.status,
      201,
      `5,000-place preview must succeed (${await bulkPlacesPreviewRes.clone().text()})`
    );
    const bulkPlacesPreview = (await bulkPlacesPreviewRes.json()) as {
      data: { id: number };
    };
    const bulkPlacesCommitRes = await send(
      importApp,
      `/v2/imports/${bulkPlacesPreview.data.id}/commit`,
      {
        method: 'POST',
        headers: { cookie: importEditorCookie },
      }
    );
    assert.equal(
      bulkPlacesCommitRes.status,
      200,
      `5,000-place commit must succeed without hitting driver param limit (${await bulkPlacesCommitRes.clone().text()})`
    );
    const bulkPlacesCommitted = (await bulkPlacesCommitRes.json()) as {
      data: { status: string; resultSummary: { createdPlaces: number } | null };
    };
    assert.equal(bulkPlacesCommitted.data.status, 'committed');
    assert.equal(bulkPlacesCommitted.data.resultSummary?.createdPlaces, 5_000);
    const persistedBulkPlaces = await db
      .select({ id: tables.places.id })
      .from(tables.places)
      .where(
        and(
          eq(tables.places.communityId, communityA),
          eq(tables.places.region, 'Contract5kRegion')
        )
      );
    assert.equal(persistedBulkPlaces.length, 5_000);

    const bulkStoriesCsv =
      'title,visibility\n' +
      Array.from(
        { length: 5_000 },
        (_, i) => `Contract5k Story ${i + 1},editors`
      ).join('\n') +
      '\n';
    const bulkStoriesForm = buildImportMultipart({
      kind: 'stories',
      csvFilename: 'contract-5k-stories.csv',
      csvText: bulkStoriesCsv,
    });
    const bulkStoriesPreviewRes = await send(importApp, '/v2/imports/preview', {
      method: 'POST',
      headers: {
        cookie: importEditorCookie,
        'content-type': bulkStoriesForm.contentType,
      },
      body: bulkStoriesForm.body,
    });
    assert.equal(
      bulkStoriesPreviewRes.status,
      201,
      `5,000-story preview must succeed (${await bulkStoriesPreviewRes.clone().text()})`
    );
    const bulkStoriesPreview = (await bulkStoriesPreviewRes.json()) as {
      data: { id: number };
    };
    const bulkStoriesCommitRes = await send(
      importApp,
      `/v2/imports/${bulkStoriesPreview.data.id}/commit`,
      {
        method: 'POST',
        headers: { cookie: importEditorCookie },
      }
    );
    assert.equal(
      bulkStoriesCommitRes.status,
      200,
      `5,000-story commit must succeed without hitting driver param limit (${await bulkStoriesCommitRes.clone().text()})`
    );
    const bulkStoriesCommitted = (await bulkStoriesCommitRes.json()) as {
      data: {
        status: string;
        resultSummary: { createdStories: number } | null;
      };
    };
    assert.equal(bulkStoriesCommitted.data.status, 'committed');
    assert.equal(
      bulkStoriesCommitted.data.resultSummary?.createdStories,
      5_000
    );
    const persistedBulkStories = await db
      .select({ id: tables.stories.id })
      .from(tables.stories)
      .where(
        and(
          eq(tables.stories.communityId, communityA),
          like(tables.stories.title, 'Contract5k Story %')
        )
      );
    assert.equal(persistedBulkStories.length, 5_000);

    // #282: media staged ahead of the preview with POST /v2/media and
    // referenced by file id (`mediaFileIds`) on both backends. The preview
    // holds the existing row in the same transaction as the manifest (it turns
    // inactive and unreachable), a second preview cannot claim it, discard
    // removes it with its bytes, and commit activates it instead.
    const stagedPngBytes = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    ]);
    const stageImportMedia = async (filename: string) => {
      const uploadRes = await send(
        importApp,
        `/v2/media?filename=${filename}`,
        {
          method: 'POST',
          headers: {
            cookie: importEditorCookie,
            'content-type': 'image/png',
            'content-length': String(stagedPngBytes.byteLength),
            'x-content-sha256': createHash('sha256')
              .update(stagedPngBytes)
              .digest('hex'),
          },
          body: stagedPngBytes,
        }
      );
      assert.equal(
        uploadRes.status,
        201,
        `staged import media upload must succeed (${await uploadRes.clone().text()})`
      );
      return ((await uploadRes.json()) as { data: { id: string } }).data.id;
    };
    const stagedPreviewForm = (fileId: string) =>
      buildImportMultipart({
        kind: 'places',
        csvFilename: 'contract-staged.csv',
        csvText: `name,photo\nContract Staged Place,${fileId}\n`,
        fields: { mediaFileIds: JSON.stringify([fileId]) },
      });
    const stagedMediaRow = (fileId: string) =>
      db
        .select({
          isActive: tables.files.isActive,
          storageKey: tables.files.storageKey,
        })
        .from(tables.files)
        .where(eq(tables.files.id, fileId));

    const discardedStagedId = await stageImportMedia('contract-staged.png');
    const discardedStagedForm = stagedPreviewForm(discardedStagedId);
    const discardedStagedRes = await send(importApp, '/v2/imports/preview', {
      method: 'POST',
      headers: {
        cookie: importEditorCookie,
        'content-type': discardedStagedForm.contentType,
      },
      body: discardedStagedForm.body,
    });
    assert.equal(
      discardedStagedRes.status,
      201,
      `preview with staged media must succeed (${await discardedStagedRes.clone().text()})`
    );
    const discardedStaged = (await discardedStagedRes.json()) as {
      data: { id: number; stagedMediaCount: number };
    };
    assert.equal(discardedStaged.data.stagedMediaCount, 1);
    const [heldRow] = await stagedMediaRow(discardedStagedId);
    assert.equal(Boolean(heldRow!.isActive), false);
    assert.equal(
      (
        await send(importApp, `/v2/media/${discardedStagedId}`, {
          headers: { cookie: importEditorCookie },
        })
      ).status,
      404
    );
    // Held media belongs to that manifest: a second preview gets the same
    // not-found as a missing id.
    const claimedForm = stagedPreviewForm(discardedStagedId);
    const claimedRes = await send(importApp, '/v2/imports/preview', {
      method: 'POST',
      headers: {
        cookie: importEditorCookie,
        'content-type': claimedForm.contentType,
      },
      body: claimedForm.body,
    });
    assert.equal(claimedRes.status, 404);
    assert.deepEqual(await claimedRes.json(), { error: 'Not found' });
    const discardedHeldKey = String(heldRow!.storageKey);
    assert.equal(importStorageMap.has(discardedHeldKey), true);
    const stagedDiscardRes = await send(
      importApp,
      `/v2/imports/${discardedStaged.data.id}`,
      { method: 'DELETE', headers: { cookie: importEditorCookie } }
    );
    assert.equal(
      stagedDiscardRes.status,
      200,
      `discarding a preview with staged media must succeed (${await stagedDiscardRes.clone().text()})`
    );
    assert.equal((await stagedMediaRow(discardedStagedId)).length, 0);
    assert.equal(importStorageMap.has(discardedHeldKey), false);

    const committedStagedId = await stageImportMedia(
      'contract-staged-commit.png'
    );
    const committedStagedForm = stagedPreviewForm(committedStagedId);
    const committedStagedRes = await send(importApp, '/v2/imports/preview', {
      method: 'POST',
      headers: {
        cookie: importEditorCookie,
        'content-type': committedStagedForm.contentType,
      },
      body: committedStagedForm.body,
    });
    assert.equal(
      committedStagedRes.status,
      201,
      `second preview with staged media must succeed (${await committedStagedRes.clone().text()})`
    );
    const committedStagedManifest = (
      (await committedStagedRes.json()) as { data: { id: number } }
    ).data.id;
    const stagedCommitRes = await send(
      importApp,
      `/v2/imports/${committedStagedManifest}/commit`,
      { method: 'POST', headers: { cookie: importEditorCookie } }
    );
    assert.equal(
      stagedCommitRes.status,
      200,
      `committing staged media must succeed (${await stagedCommitRes.clone().text()})`
    );
    const [activatedRow] = await stagedMediaRow(committedStagedId);
    assert.equal(Boolean(activatedRow!.isActive), true);
    assert.equal(
      (
        await db
          .select({ id: tables.attachments.id })
          .from(tables.attachments)
          .where(eq(tables.attachments.fileId, committedStagedId))
      ).length,
      1
    );

    // Slice 13a PostgreSQL concurrency race (PR #258 Greptile P1):
    // A cleanup sweep that deleted objects and paused before markJobCleanedUp
    // must block behind the reclaimed writer's failExportJob lock and then
    // fail PostgreSQL READ COMMITTED EvalPlanQual re-evaluation so it cannot
    // mark cleanedUpAt or clear zipUploadId over the writer's failure write.
    if (dialectOf(database) === 'postgresql') {
      const [exportAdmin] = await db
        .select({ id: tables.users.id })
        .from(tables.users)
        .where(eq(tables.users.email, adminEmail))
        .limit(1);
      assert.ok(exportAdmin, 'admin user must exist for export race test');

      const exportRepo = new CommunityExportRepository(database);
      const exportObjects = new Map<string, Uint8Array>();
      const abortedUploads: Array<{ key: string; uploadId: string }> = [];
      const exportStorage: FoundationStorage = {
        async read(key) {
          const bytes = exportObjects.get(key);
          return bytes ? { body: bytes, size: bytes.byteLength } : null;
        },
        async delete(key) {
          exportObjects.delete(key);
        },
        async abortMultipartUpload(key, uploadId) {
          abortedUploads.push({ key, uploadId });
        },
      };

      const baseMs = instant.getTime() + 7_200_000;
      const raceJobId = crypto.randomUUID();
      const manifestKey = `communities/${communityA}/exports/${raceJobId}/manifest.json`;
      const zipKey = `communities/${communityA}/exports/${raceJobId}/media.zip`;
      const reserved = await exportRepo.reserveExportJob({
        jobId: raceJobId,
        communityId: communityA,
        requestedBy: exportAdmin.id,
        manifestStorageKey: manifestKey,
        zipStorageKey: zipKey,
        createdAtMs: baseMs,
        expiresAtMs: baseMs + 900_000,
        windowStartMs: baseMs - 3_600_000,
        windowMs: 3_600_000,
        maxPerCommunity: 10,
        maxPerAccount: 10,
        now: new Date(baseMs),
      });
      assert.equal(reserved.status, 'reserved');
      exportObjects.set(manifestKey, new Uint8Array([1, 2, 3]));
      exportObjects.set(zipKey, new Uint8Array([4, 5, 6]));

      const sweepNowMs = baseMs + EXPORT_GENERATION_STALE_MS + 5_000;
      const exportSvc = new CommunityExportService(exportRepo, exportStorage, {
        now: () => new Date(sweepNowMs),
      });

      let markEntered!: () => void;
      const markEnteredPromise = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      let releaseMark!: () => void;
      const markReleasedPromise = new Promise<void>((resolve) => {
        releaseMark = resolve;
      });
      const origMark = exportRepo.markJobCleanedUp.bind(exportRepo);
      let pauseFirstMark = true;
      exportRepo.markJobCleanedUp = async (input) => {
        if (pauseFirstMark) {
          pauseFirstMark = false;
          markEntered();
          await markReleasedPromise;
        }
        return origMark(input);
      };

      const sweep1Promise = exportSvc.cleanupExpiredExports({
        communityId: communityA,
      });
      void sweep1Promise.then(ignore, ignore);
      await withDeadline(
        markEnteredPromise,
        5000,
        'export sweep1 pause before markJobCleanedUp'
      );
      assert.equal(exportObjects.has(manifestKey), false);
      assert.equal(exportObjects.has(zipKey), false);

      // Reclaimed writer finishes writing a leftover object, fails its own
      // cleanup, and locks the row in failExportJob while Sweep 1 resumes.
      exportObjects.set(zipKey, new Uint8Array([9, 8, 7, 6]));
      const failAtMs = sweepNowMs + 1_000;
      await db.transaction(async (tx: any) => {
        await tx
          .update(tables.exportJobs)
          .set({
            status: 'failed',
            completedAt: failAtMs,
            cleanedUpAt: null,
            zipUploadId: 'writer-leftover-upload',
          })
          .where(
            and(
              eq(tables.exportJobs.id, raceJobId),
              eq(tables.exportJobs.communityId, communityA),
              inArray(tables.exportJobs.status, ['generating', 'failed']),
              isNull(tables.exportJobs.completedAt)
            )
          );
        releaseMark();
        const blocked = await waitForBlocked(tx, 1, Date.now() + 4000);
        assert.ok(
          blocked >= 1,
          'stale sweep markJobCleanedUp must block behind writer failExportJob row lock'
        );
      });

      const sweep1Res = await withDeadline(
        sweep1Promise,
        5000,
        'export sweep1 completion'
      );
      assert.deepEqual(sweep1Res, { cleanedCount: 0, failedCount: 0 });

      const afterSweep1 = await exportRepo.findJobById(raceJobId);
      assert.ok(afterSweep1);
      assert.equal(afterSweep1.status, 'failed');
      assert.equal(afterSweep1.completedAt, failAtMs);
      assert.equal(afterSweep1.cleanedUpAt, null);
      assert.equal(afterSweep1.zipUploadId, 'writer-leftover-upload');
      assert.equal(exportObjects.has(zipKey), true);

      // Next sweep performs a fresh delete/abort pass and marks cleaned.
      const sweep2Res = await exportSvc.cleanupExpiredExports({
        communityId: communityA,
      });
      assert.deepEqual(sweep2Res, { cleanedCount: 1, failedCount: 0 });
      assert.equal(exportObjects.has(zipKey), false);
      assert.equal(
        abortedUploads.some((u) => u.uploadId === 'writer-leftover-upload'),
        true
      );
      const afterSweep2 = await exportRepo.findJobById(raceJobId);
      assert.ok(afterSweep2);
      assert.notEqual(afterSweep2.cleanedUpAt, null);
      assert.equal(afterSweep2.zipUploadId, null);
    }
  } finally {
    for (const id of communityIds) {
      await db
        .delete(tables.exportTokens)
        .where(eq(tables.exportTokens.communityId, id));
      await db
        .delete(tables.exportJobs)
        .where(eq(tables.exportJobs.communityId, id));
      await db
        .delete(tables.importManifests)
        .where(eq(tables.importManifests.communityId, id));
      await db
        .delete(tables.storyPlaces)
        .where(eq(tables.storyPlaces.communityId, id));
      await db
        .delete(tables.storySpeakers)
        .where(eq(tables.storySpeakers.communityId, id));
      await db
        .delete(tables.externalMediaLinks)
        .where(eq(tables.externalMediaLinks.communityId, id));
      await db
        .delete(tables.attachments)
        .where(eq(tables.attachments.communityId, id));
      await db.delete(tables.stories).where(eq(tables.stories.communityId, id));
      await db
        .delete(tables.speakers)
        .where(eq(tables.speakers.communityId, id));
      await db.delete(tables.places).where(eq(tables.places.communityId, id));
      await db
        .delete(tables.auditEntries)
        .where(eq(tables.auditEntries.communityId, id));
    }
    for (const id of fileIds) {
      await db.delete(media).where(eq(media.fileId, id));
      await db.delete(tables.files).where(eq(tables.files.id, id));
    }
    for (const id of communityIds) {
      await db.delete(media).where(eq(media.communityId, id));
      await db.delete(tables.files).where(eq(tables.files.communityId, id));
    }
    // Auth/security audit entries reference the seeded accounts (actorId)
    // and communities; delete them with their parents. Entries may also carry
    // null communityId (system-level auth events), so they cannot be removed
    // by community alone.
    await db
      .delete(tables.auditEntries)
      .where(inArray(tables.auditEntries.actorId, userIds));
    for (const id of userIds) {
      await db
        .delete(tables.auditEntries)
        .where(eq(tables.auditEntries.actorId, id));
      await db.delete(sessions).where(eq(sessions.userId, id));
      await db.delete(tables.users).where(eq(tables.users.id, id));
    }
    for (const id of communityIds)
      await db.delete(tables.communities).where(eq(tables.communities.id, id));
  }
}
