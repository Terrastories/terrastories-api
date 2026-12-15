import { CommunityErasureService } from './services/community-erasure.service.js';
import type { ErasureRecordStore } from './services/erasure-record-store.js';
import { sessionLifetime } from './shared/session-policy.js';
import { withDeadline } from './shared/deadline.js';
import { registerExploreAdapter } from './explore-adapter.js';
import { ExploreAdapterRepository } from './repositories/explore-adapter.repository.js';
import { CommunityReadsRepository } from './repositories/community-reads.repository.js';
import { CommunityWritesRepository } from './repositories/community-writes.repository.js';
import { MediaWritesRepository } from './repositories/media-writes.repository.js';
import { ImportsRepository } from './repositories/imports.repository.js';
import { PublicCommunitiesRepository } from './repositories/public-communities.repository.js';
import { StoryWritesRepository } from './repositories/story-writes.repository.js';
import { UserManagementRepository } from './repositories/user-management.repository.js';
import { registerCommunityReadRoutes } from './routes/community-reads.hono.js';
import { registerCommunityWriteRoutes } from './routes/community-writes.hono.js';
import { registerMediaRoutes } from './routes/media-writes.hono.js';
import { registerImportRoutes } from './routes/imports.hono.js';
import { registerPublicCommunityRoutes } from './routes/public-communities.hono.js';
import { registerUserManagementRoutes } from './routes/user-management.hono.js';
import { registerStoryWriteRoutes } from './routes/story-writes.hono.js';
import { registerCommunityExportRoutes } from './routes/community-export.hono.js';
import { CommunityExportRepository } from './repositories/community-export.repository.js';
import { registerCommunitySovereigntyRoutes } from './routes/community-sovereignty.hono.js';
import { CommunitySovereigntyRepository } from './repositories/community-sovereignty.repository.js';
import { registerCommunityAuditRoutes } from './routes/community-audit.hono.js';
import { CommunityAuditRepository } from './repositories/community-audit.repository.js';
import { registerAdminRoutes } from './routes/admin.hono.js';
import { AdminRepository } from './repositories/admin.repository.js';
import {
  registerProtectedAuthRecoveryRoutes,
  registerPublicAuthRecoveryRoutes,
} from './routes/auth-recovery.hono.js';
import { registerPublicBootstrapRoutes } from './routes/bootstrap.hono.js';
import { AuthRecoveryRepository } from './repositories/auth-recovery.repository.js';
import { AuthRecoveryService } from './services/auth-recovery.service.js';
import { BootstrapRepository } from './repositories/bootstrap.repository.js';
import { BootstrapService } from './services/bootstrap.service.js';
import { MediaCleanupCoordinator } from './services/media-cleanup.service.js';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  AUTH_LOGIN_FAILURE_BODY,
  DERIVED_KEY_PATTERN,
  ARGON2ID_ALGORITHM,
  AuthLoginRejected,
  clientIpOf,
  isCanonicalArgon2idParams,
  isCanonicalVerifierSalt,
  isDerivedKeyOrBcryptHash,
  sessionCookieMaxAge,
  type SessionKind,
} from './shared/auth-policy.js';
import type {
  FoundationUser,
  HonoFoundationRepository,
} from './repositories/hono-foundation.repository.js';
import {
  HonoFoundationService,
  tokenDigest,
  type FoundationStorage,
} from './services/hono-foundation.service.js';
import { HonoAuthRepository } from './repositories/hono-auth.repository.js';
import { HonoAuthService } from './services/hono-auth.service.js';
import { CONFLICT_BODY } from './services/community-writes.service.js';
import type { WorkersPlan } from './config/v2-runtime.js';
import { createJsonLogger, type Logger } from './shared/observability/log.js';
import {
  CLIENT_REQUEST_ID_HEADER,
  ERROR_ID_HEADER,
  REQUEST_ID_HEADER,
  requestLog,
  requestRoute,
} from './shared/observability/request-log.js';

/** JSON API: nothing loads, nothing frames it, downloads are sandboxed. */
const V2_CONTENT_SECURITY_POLICY =
  "default-src 'none'; frame-ancestors 'none'; sandbox";
/**
 * Baseline security headers of every V2 response. Exported so the Workers
 * entrypoint can put the same set on its own pre-app config refusal.
 */
export const V2_BASELINE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': V2_CONTENT_SECURITY_POLICY,
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-site',
};
/** The media byte routes a frontend embeds from another origin. */
const MEDIA_EMBED_PATH =
  /^\/(?:v2\/(?:media\/[^/]+|public\/communities\/[^/]+\/media\/[^/]+)|explore\/media\/[^/]+)$/;

/**
 * HSTS only over https: the local field kit may serve plain http, and
 * browsers ignore the header there anyway. Behind a trusted proxy the
 * forwarded proto must be exactly `https`: the proxy must overwrite it, so a
 * multi-value (appended) list is ambiguous and ignored.
 */
export function v2HstsHeaders(
  request: Request,
  trustProxy?: boolean
): Record<string, string> {
  const secure =
    new URL(request.url).protocol === 'https:' ||
    (trustProxy === true &&
      request.headers.get('x-forwarded-proto')?.trim() === 'https');
  return secure ? { 'Strict-Transport-Security': 'max-age=31536000' } : {};
}

/**
 * Security response headers on every V2 response, preflights and early
 * refusals included (issue #138). Set after `next()` so a handler's own value
 * never weakens the policy. Plain `c.header` only, so it runs unchanged on
 * Node and Workers.
 */
export function v2SecurityHeaders(trustProxy?: boolean): MiddlewareHandler {
  return async (c, next) => {
    await next();
    // Preflights are answered by cors() below, before the later no-store
    // middleware runs, so no-store is also guaranteed here.
    if (!c.res.headers.has('Cache-Control'))
      c.header('Cache-Control', 'no-store');
    for (const [name, value] of Object.entries(V2_BASELINE_SECURITY_HEADERS))
      c.header(name, value);
    // Media bytes are embedded by the allowed frontend origin (img/video/audio
    // src) and so must not be blocked by CORP. Only a successful read
    // (200/206 GET/HEAD) qualifies: denials, errors and mutations such as
    // DELETE stay same-site.
    if (
      MEDIA_EMBED_PATH.test(c.req.path) &&
      ['GET', 'HEAD'].includes(c.req.method) &&
      [200, 206].includes(c.res.status)
    )
      c.header('Cross-Origin-Resource-Policy', 'cross-origin');
    for (const [name, value] of Object.entries(
      v2HstsHeaders(c.req.raw, trustProxy)
    ))
      c.header(name, value);
    c.res.headers.delete('X-Powered-By');
  };
}

export type RequestHandler = (request: Request) => Promise<Response>;
export interface FoundationOptions {
  repository: HonoFoundationRepository;
  storage: FoundationStorage;
  erasureStore?: ErasureRecordStore;
  /**
   * Enforce SPEC-V2 §7: a community administrator holding no active recovery
   * code may only use `/v2/auth/*` (to generate codes) until they do.
   * Production entrypoints set it; it is opt-in so fixtures that seed
   * administrators without codes keep working.
   */
  requireRecoveryCodes?: boolean;
  /**
   * Prelogin HMAC key (`AUTH_SERVER_SECRET`). Without it `POST
   * /v2/auth/prelogin` fails closed with 503 instead of answering with a
   * predictable fake (SPEC-V2 §7 step 1).
   */
  serverSecret?: string;
  /**
   * Operator-provided installation bootstrap secret (`BOOTSTRAP_SECRET`,
   * SPEC-V2 §7 "Bootstrap and account lifecycle"). Without it the fresh
   * installation stays closed for bootstrap and `GET /v2/bootstrap` answers
   * `open:false` (fail closed; PR #252 bot finding 1).
   */
  bootstrapSecret?: string;
  secureCookies?: boolean;
  publicOrigin?: string;
  corsOrigins?: string[];
  now?: () => Date;
  /** Cloudflare Workers: `cf-connecting-ip` is set by the platform (finding E). */
  isWorkers?: boolean;
  /** Workers plan tier (`'free'` default | `'paid'`, #295). */
  workersPlan?: WorkersPlan;
  /** A trusted reverse proxy is configured, so `x-forwarded-for` is usable. */
  trustProxy?: boolean;
  /**
   * Explicit name of the header the trusted proxy overwrites with the client
   * address (`TRUSTED_PROXY_HEADER=x-real-ip`). Passed through verbatim; see
   * ClientIpOptions.trustedProxyHeader.
   */
  trustedProxyHeader?: 'x-real-ip' | undefined;
  /** The transport's observed peer address, when it can be read (Node socket). */
  clientAddress?: (c: Context) => string | null;
  mediaCleanup?: MediaCleanupCoordinator;
  /** Optional local CA fingerprint surfaced once on field-kit bootstrap (§7). */
  fieldKitCaFingerprint?: string;
  /** Enforce D1 commit-plan budgets and 1/UTC-day import cap even outside D1. */
  enforceD1Budget?: boolean;
  /** Optional instance-level public Mapbox token (`pk.*`) fallback. */
  mapboxAccessToken?: string;
  /** Offline mode ignores Mapbox/Protomaps external provider credentials. */
  offlineMode?: boolean;
  /**
   * Deadline for the /ready probes — database, plus storage where the
   * adapter provides one (Node local storage; default 3000 ms).
   */
  readinessTimeoutMs?: number;
  /**
   * Register work that may outlive its request (e.g. past the /ready
   * deadline) so a Node shutdown can await it before closing the database.
   */
  trackWork?: (work: Promise<unknown>) => void;
  /**
   * Structured logger (#143). Every line goes through the single redaction
   * pass in `shared/observability/log.ts`; the Node entrypoint supplies
   * `LOG_LEVEL`, Workers use the content-free default.
   */
  logger?: Logger;
}
const preloginSchema = z
  .object({
    identifier: z.string().min(1).max(254),
    communitySlug: z.string().min(1).max(255).optional(),
  })
  .strict();
/**
 * A client-derived key as the wire carries it: a 64-hex Argon2id digest, or
 * the bcrypt hash string a wrapped Rails account sends (SPEC-V2 §7 step 4).
 * The wire shape is not the algorithm selector — the stored account decides —
 * so a shape that does not match the account is an ordinary uniform 401 from
 * the service, never a 400 that would reveal the account's algorithm. A value
 * that is neither shape is malformed input and fails here, before resolution,
 * independently of any account.
 */
const derivedKeyWire = z
  .string()
  .refine(isDerivedKeyOrBcryptHash, { message: 'Invalid derived key' });
const loginSchema = z
  .object({
    identifier: z.string().min(1).max(254),
    communitySlug: z.string().min(1).max(255).optional(),
    derivedKey: derivedKeyWire,
    upgrade: z
      .object({
        algorithm: z.string().min(1).max(64),
        salt: z.string().min(1).max(128),
        params: z.record(z.string(), z.unknown()),
        // The upgrade material is always the Argon2id digest; the wrapped
        // bcrypt string is the login's own `derivedKey`, never this field.
        derivedKey: z.string().regex(DERIVED_KEY_PATTERN),
      })
      .strict()
      .optional(),
    deviceSession: z.boolean().optional(),
  })
  .strict();
const mePatchSchema = z
  .object({
    displayName: z.string().trim().min(1).max(255).nullable().optional(),
    // Same bounds as the admin edit (src/shared/schemas/users-admin.ts).
    username: z.string().trim().min(1).max(254).optional(),
    email: z.string().trim().email().max(254).optional(),
    // Step-up: required (checked in the service, uniformly) whenever a login
    // identifier changes; ignored for a display-name-only patch.
    currentDerivedKey: derivedKeyWire.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.displayName !== undefined ||
      value.username !== undefined ||
      value.email !== undefined
  );
const passwordChangeSchema = z
  .object({
    // A still-wrapped account verifies its bcrypt hash string as the current
    // key; the new material below is always the Argon2id digest.
    currentDerivedKey: derivedKeyWire,
    algorithm: z.literal(ARGON2ID_ALGORITHM),
    salt: z.string().min(1).max(128),
    params: z.record(z.string(), z.unknown()),
    derivedKey: z.string().regex(DERIVED_KEY_PATTERN),
  })
  .strict();
const publicUser = (user: FoundationUser) => ({
  id: user.id,
  email: user.email,
  username: user.username,
  displayName: user.displayName,
  role: user.role,
  communityId: user.communityId,
});

export type FoundationHonoEnv = {
  Variables: {
    actor: FoundationUser;
    sessionKind: SessionKind;
    sessionTokenHash: string;
    requestId: string;
    requestStartedAt: number;
  };
};

export function createHonoApp(options: FoundationOptions) {
  const app = new Hono<FoundationHonoEnv>();
  const logger = options.logger ?? createJsonLogger();
  const service = new HonoFoundationService(
    options.repository,
    options.storage
  );
  const authRepository = new HonoAuthRepository(options.repository.connection);
  const authService = new HonoAuthService(
    authRepository,
    options.repository,
    options.serverSecret,
    new UserManagementRepository(options.repository.connection)
  );
  const authRecoveryService = new AuthRecoveryService(
    new AuthRecoveryRepository(options.repository.connection),
    authRepository,
    options.serverSecret
  );
  const bootstrapRepository = new BootstrapRepository(
    options.repository.connection
  );
  const bootstrapService = new BootstrapService(
    bootstrapRepository,
    authRepository,
    {
      serverSecret: options.serverSecret,
      fieldKitCaFingerprint: options.fieldKitCaFingerprint,
      bootstrapSecret: options.bootstrapSecret,
    }
  );
  const configuredOrigin =
    options.publicOrigin === undefined
      ? undefined
      : new URL(options.publicOrigin).origin;
  if (configuredOrigin && configuredOrigin !== options.publicOrigin)
    throw new Error('publicOrigin must be an origin without path');
  const now = options.now ?? (() => new Date());
  const corsOrigins = new Set(options.corsOrigins ?? []);
  for (const origin of corsOrigins) {
    const parsed = new URL(origin);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.origin !== origin ||
      origin.includes('*')
    )
      throw new Error('Invalid CORS origin');
  }
  // Registered first so every response — including early refusals, error
  // responses and CORS preflights — carries the correlation id and one line.
  app.use('*', requestLog(logger));
  // Registered before CORS so a preflight that CORS answers itself still
  // carries the headers.
  app.use('*', v2SecurityHeaders(options.trustProxy));
  app.use(
    '*',
    cors({
      origin: (origin) => (corsOrigins.has(origin) ? origin : undefined),
      credentials: true,
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'x-content-sha256',
        'x-amz-checksum-sha256',
        'x-amz-content-sha256',
        'x-request-id',
      ],
      exposeHeaders: [
        'ETag',
        REQUEST_ID_HEADER,
        CLIENT_REQUEST_ID_HEADER,
        ERROR_ID_HEADER,
        // Retry-After: clients read it on 429 and 503 upload_completion_pending.
        'Retry-After',
      ],
    })
  );
  const cookie = {
    httpOnly: true,
    secure: options.secureCookies ?? true,
    sameSite: 'Strict' as const,
    path: '/',
    maxAge: sessionLifetime / 1000,
  };
  // The renewal/issue cookie of a live session. `standard` carries the
  // 12-hour idle window; `device` carries its remaining absolute lifetime, so a
  // browser restart cannot silently shorten the opt-in and the cookie never
  // outlives the row that enforces it (§7 "Sessions", finding F).
  const sessionCookie = (
    kind: SessionKind,
    absoluteExpiresAt?: number | null,
    at?: number
  ) => ({
    ...cookie,
    maxAge: sessionCookieMaxAge(kind, absoluteExpiresAt ?? undefined, at),
  });
  // The client address for the per-IP throttle: only real signals are trusted
  // (finding E).
  const ipFor = (c: Context): string =>
    clientIpOf(c.req.raw.headers, {
      isWorkers: options.isWorkers,
      trustProxy: options.trustProxy,
      trustedProxyHeader: options.trustedProxyHeader,
      remoteAddress: options.clientAddress ? options.clientAddress(c) : null,
    });
  const sovereigntyRepository = new CommunitySovereigntyRepository(
    options.repository.connection
  );
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      const origin = c.req.header('Origin');
      if (
        (origin &&
          origin !== (configuredOrigin ?? new URL(c.req.url).origin) &&
          !corsOrigins.has(origin)) ||
        (c.req.header('Sec-Fetch-Site') === 'cross-site' &&
          (!origin || !corsOrigins.has(origin)))
      )
        return c.json({ error: 'Forbidden' }, 403);
    }
    // Resolve persisted notice deadlines before any public or authenticated read.
    // A bounded backlog fails closed until subsequent requests/ticks drain it.
    // /ready bounds these calls too, so a stalled database cannot hang it.
    const guard = <T>(work: Promise<T>) => {
      if (c.req.path !== '/ready') return work;
      // The deadline abandons the wait, not the work: keep it tracked.
      options.trackWork?.(work);
      return withDeadline(work, options.readinessTimeoutMs ?? 3000);
    };
    if (
      c.req.path !== '/health' &&
      !(await guard(sovereigntyRepository.applyDueWithdrawals(now())))
    )
      return c.json({ error: 'Service unavailable' }, 503);
    if (
      c.req.path !== '/health' &&
      !(await guard(sovereigntyRepository.activateDueErasures(now())))
    )
      return c.json({ error: 'Service unavailable' }, 503);
    await next();
  });
  app.onError((error, c) => {
    const requestId = c.get('requestId');
    const startedAt = c.get('requestStartedAt');
    // A server-side id joins the response to exactly this line. The error
    // object is reduced by the logger to class name and safe code: messages
    // (Drizzle embeds bound parameters), stacks and frames never reach a log
    // sink.
    const errorId = crypto.randomUUID();
    logger.error(
      'http.error',
      {
        requestId,
        errorId,
        method: c.req.method,
        route: requestRoute(c),
        status: 503,
        durationMs:
          typeof startedAt === 'number' ? Date.now() - startedAt : undefined,
      },
      error
    );
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (requestId) headers[REQUEST_ID_HEADER] = requestId;
    headers[ERROR_ID_HEADER] = errorId;
    return Response.json(
      { error: 'Service unavailable' },
      { status: 503, headers }
    );
  });
  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.get('/health', (c) => c.json({ status: 'ok' }));
  app.get('/ready', async (c) => {
    const probes: Promise<unknown>[] = [options.repository.readiness()];
    // Node local storage also probes its media root. Workers adapters omit
    // the probe, and `isWorkers` keeps Workers /ready database-only anyway.
    // Both probes share the one readiness deadline.
    if (!options.isWorkers && options.storage.readinessProbe)
      probes.push(options.storage.readinessProbe());
    await withDeadline(Promise.all(probes), options.readinessTimeoutMs ?? 3000);
    return c.json({ status: 'ready' });
  });
  app.post(
    '/v2/auth/prelogin',
    bodyLimit({
      maxSize: 4096,
      onError: (c) => c.json({ error: 'Request too large' }, 413),
    }),
    async (c) => {
      if (
        c.req.header('Content-Type')?.split(';')[0].trim() !==
        'application/json'
      )
        return c.json({ error: 'Expected JSON' }, 415);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request' }, 400);
      }
      const parsed = preloginSchema.safeParse(body);
      if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
      const result = await authService.prelogin(parsed.data);
      // Unconfigured secret is a server fault, not a credential failure: the
      // body stays content-free and names no setting (SPEC-V2 §7).
      if (!result) return c.json({ error: 'Service unavailable' }, 503);
      return c.json(result);
    }
  );
  app.post(
    '/v2/auth/login',
    bodyLimit({
      maxSize: 4096,
      onError: (c) => c.json({ error: 'Request too large' }, 413),
    }),
    async (c) => {
      if (
        c.req.header('Content-Type')?.split(';')[0].trim() !==
        'application/json'
      )
        return c.json({ error: 'Expected JSON' }, 415);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request' }, 400);
      }
      const parsed = loginSchema.safeParse(body);
      if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
      // Unconfigured secret is a server fault, not a credential failure: the
      // body stays content-free and names no setting (SPEC-V2 §7).
      if (!options.serverSecret)
        return c.json({ error: 'Service unavailable' }, 503);
      try {
        const result = await authService.login(
          {
            ...parsed.data,
            previousToken: getCookie(c, 'ts_session'),
          },
          ipFor(c),
          now(),
          c.req.header('user-agent')
        );
        setCookie(c, 'ts_session', result.token, sessionCookie(result.kind));
        return c.json({ user: publicUser(result.user) });
      } catch (error) {
        // Every rejected attempt answers one identical 401 body (§6.2, §7).
        if (error instanceof AuthLoginRejected)
          return c.json(AUTH_LOGIN_FAILURE_BODY, 401);
        throw error;
      }
    }
  );
  // Canonical V2 unauthenticated public routes must register before the
  // `/v2/*` session gate.
  registerPublicAuthRecoveryRoutes(app, {
    service: authRecoveryService,
    ipFor,
    now,
    setSessionCookie: (c, token, kind) =>
      setCookie(c, 'ts_session', token, sessionCookie(kind)),
    publicUser,
  });
  registerPublicBootstrapRoutes(app, {
    service: bootstrapService,
    ipFor,
    now,
    setSessionCookie: (c, token, kind) =>
      setCookie(c, 'ts_session', token, sessionCookie(kind)),
  });
  registerPublicCommunityRoutes(app, {
    repository: new PublicCommunitiesRepository(options.repository.connection),
    storage: options.storage,
    publicOrigin: configuredOrigin,
    offlineMode: options.offlineMode,
  });
  app.use('/v2/*', async (c, next) => {
    const session = await service.actor(
      getCookie(c, 'ts_session'),
      now(),
      true
    );
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    c.set('actor', session.user);
    c.set('sessionKind', session.kind);
    c.set('sessionTokenHash', session.tokenHash);
    if (
      session.user.communityId !== null &&
      !['/v2/community/sovereignty', '/v2/community/erasure'].includes(
        c.req.path
      ) &&
      // Fail closed: gates were requested, so a missing result denies.
      (session.gates === undefined || session.gates.erasurePending)
    )
      return c.json({ error: 'Forbidden' }, 403);
    // SPEC-V2 §7: a community administrator must generate recovery codes
    // before any other administrative action. Only the auth surface stays
    // reachable so the codes can be generated (or the session ended).
    if (
      options.requireRecoveryCodes === true &&
      session.user.role === 'admin' &&
      session.user.communityId !== null &&
      !c.req.path.startsWith('/v2/auth/') &&
      !session.gates?.recoveryCodesActive
    )
      return c.json(
        { error: 'Recovery codes required', code: 'recovery_codes_required' },
        403
      );
    await next();
    if (
      c.res.status < 400 &&
      !['/v2/auth/logout', '/v2/auth/revoke', '/v2/auth/password'].includes(
        c.req.path
      )
    )
      setCookie(
        c,
        'ts_session',
        getCookie(c, 'ts_session')!,
        sessionCookie(session.kind, session.absoluteExpiresAt, now().getTime())
      );
  });
  app.get('/v2/auth/me', async (c) => {
    const actor = c.get('actor');
    const recoveryCodesConfirmed =
      await options.repository.hasActiveRecoveryCodes(actor.id);
    return c.json({
      user: { ...publicUser(actor), recoveryCodesConfirmed },
    });
  });
  app.post('/v2/auth/logout', async (c) => {
    const actor = c.get('actor');
    await options.repository.revokeSession(
      await tokenDigest(getCookie(c, 'ts_session')!)
    );
    await authService.auditAuthEvent({
      communityId: actor.communityId,
      actorId: actor.id,
      action: 'auth.logout',
      outcome: 'success',
      resourceType: 'session',
      resourceIds: [],
      ipAddress: ipFor(c),
      userAgent: c.req.header('user-agent'),
    });
    deleteCookie(c, 'ts_session', cookie);
    return c.body(null, 204);
  });
  const jsonBody4k = bodyLimit({
    maxSize: 4096,
    onError: (c) => c.json({ error: 'Request too large' }, 413),
  });
  app.patch('/v2/auth/me', jsonBody4k, async (c) => {
    if (
      c.req.header('Content-Type')?.split(';')[0].trim() !== 'application/json'
    )
      return c.json({ error: 'Expected JSON' }, 415);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request' }, 400);
    }
    const parsed = mePatchSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
    const actor = c.get('actor');
    const { displayName, username, email, currentDerivedKey } = parsed.data;
    if (username === undefined && email === undefined) {
      // Display name only (the refine guarantees it is present): no step-up.
      const stored = await authService.updateOwnProfile(
        actor,
        displayName ?? null,
        now()
      );
      return c.json({ user: publicUser({ ...actor, displayName: stored }) });
    }
    // A login identifier changes: step-up on the current credential, then the
    // admin-parity identity write (never role, status or communityId).
    const result = await authService.updateOwnIdentifiers(
      { user: actor, currentDerivedKey, displayName, username, email },
      ipFor(c),
      now(),
      c.req.header('user-agent')
    );
    if (result.status === 'forbidden')
      return c.json({ error: 'Forbidden' }, 403);
    if (result.status === 'conflict') return c.json(CONFLICT_BODY, 409);
    return c.json({
      user: publicUser({
        ...actor,
        displayName: result.displayName,
        username: result.username,
        email: result.email,
      }),
    });
  });
  app.post('/v2/auth/password', jsonBody4k, async (c) => {
    if (
      c.req.header('Content-Type')?.split(';')[0].trim() !== 'application/json'
    )
      return c.json({ error: 'Expected JSON' }, 415);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request' }, 400);
    }
    const parsed = passwordChangeSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
    const params = parsed.data.params;
    if (
      !isCanonicalArgon2idParams(params) ||
      !isCanonicalVerifierSalt(parsed.data.salt)
    )
      return c.json({ error: 'Password does not meet requirements' }, 400);
    const { memoryKiB, iterations, parallelism } = params as Record<
      string,
      number
    >;
    const actor = c.get('actor');
    // The verifier change fires the session-revocation trigger, so the
    // account's other sessions die first and the fresh one survives
    // (SPEC-V2 §6.8, §7 step 4). Any rejected attempt answers one identical
    // 401 body.
    let changed: { token: string } | null;
    try {
      changed = await authService.changePassword(
        {
          user: actor,
          currentDerivedKey: parsed.data.currentDerivedKey,
          derivedKey: parsed.data.derivedKey,
          salt: parsed.data.salt,
          params: { memoryKiB, iterations, parallelism },
        },
        c.get('sessionKind'),
        getCookie(c, 'ts_session'),
        ipFor(c),
        now(),
        c.req.header('user-agent')
      );
    } catch (error) {
      if (error instanceof AuthLoginRejected)
        return c.json(AUTH_LOGIN_FAILURE_BODY, 401);
      throw error;
    }
    if (!changed)
      // The authority gate lost the race to a concurrent reset.
      return c.json({ error: 'Conflict' }, 409);
    setCookie(
      c,
      'ts_session',
      changed.token,
      sessionCookie(c.get('sessionKind'))
    );
    return c.json({ user: publicUser(actor) });
  });
  app.post('/v2/auth/revoke', async (c) => {
    const actor = c.get('actor');
    await options.repository.revokeUserSessions(actor.id);
    await authService.auditAuthEvent({
      communityId: actor.communityId,
      actorId: actor.id,
      action: 'auth.session.revoke',
      outcome: 'success',
      resourceType: 'session',
      resourceIds: [],
      ipAddress: ipFor(c),
      userAgent: c.req.header('user-agent'),
    });
    deleteCookie(c, 'ts_session', cookie);
    return c.body(null, 204);
  });
  registerProtectedAuthRecoveryRoutes(app, {
    service: authRecoveryService,
    ipFor,
    now,
  });
  const communityReadsRepository = new CommunityReadsRepository(
    options.repository.connection
  );
  registerCommunityReadRoutes(app, {
    repository: communityReadsRepository,
    publicOrigin: configuredOrigin,
    mapboxAccessToken: options.mapboxAccessToken,
    offlineMode: options.offlineMode,
  });
  const mediaCleanup =
    options.mediaCleanup ??
    new MediaCleanupCoordinator(options.repository.connection, options.storage);
  registerCommunityWriteRoutes(app, {
    repository: new CommunityWritesRepository(options.repository.connection),
    readsRepository: communityReadsRepository,
    publicOrigin: configuredOrigin,
    mediaCleanup,
    mapboxAccessToken: options.mapboxAccessToken,
    offlineMode: options.offlineMode,
  });
  registerStoryWriteRoutes(app, {
    repository: new StoryWritesRepository(options.repository.connection),
    readsRepository: communityReadsRepository,
    publicOrigin: configuredOrigin,
    mediaCleanup,
  });
  registerMediaRoutes(app, {
    repository: new MediaWritesRepository(options.repository.connection),
    storage: options.storage,
    cleanup: mediaCleanup,
    publicOrigin: configuredOrigin,
  });
  registerImportRoutes(app, {
    repository: new ImportsRepository(options.repository.connection),
    storage: options.storage,
    cleanup: mediaCleanup,
    now,
    enforceD1Budget: options.enforceD1Budget ?? options.isWorkers,
    workersPlan: options.workersPlan,
    isWorkers: options.isWorkers,
  });
  registerUserManagementRoutes(app, {
    repository: new UserManagementRepository(options.repository.connection),
    publicOrigin: configuredOrigin,
    serverSecret: options.serverSecret,
  });
  registerCommunityExportRoutes(app, {
    repository: new CommunityExportRepository(options.repository.connection),
    storage: options.storage,
    isWorkers: options.isWorkers,
    workersPlan: options.workersPlan,
    now,
  });
  registerCommunitySovereigntyRoutes(app, {
    repository: sovereigntyRepository,
    erasureStore: options.erasureStore,
    erasureService: options.erasureStore
      ? new CommunityErasureService(
          sovereigntyRepository,
          options.storage,
          options.erasureStore,
          now
        )
      : undefined,
    authRepository,
    serverSecret: options.serverSecret,
    ipFor,
    now,
  });
  registerCommunityAuditRoutes(app, {
    repository: new CommunityAuditRepository(options.repository.connection),
  });
  registerAdminRoutes(app, {
    repository: new AdminRepository(options.repository.connection),
    bootstrapRepository,
    now,
  });
  // Transitional Explore read adapter (#198): Rails-shaped public reads for
  // the existing Explore client; removed once the V2 frontend is canonical.
  registerExploreAdapter(app, {
    repository: new ExploreAdapterRepository(options.repository.connection),
    storage: options.storage,
    publicOrigin: configuredOrigin,
    offlineMode: options.offlineMode,
  });
  return app;
}
