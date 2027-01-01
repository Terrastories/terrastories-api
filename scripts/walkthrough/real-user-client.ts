/**
 * The HTTP client of `npm run walkthrough:user`, with its route allowlist.
 *
 * The run may call only the routes that ROUTES lists, each with one method.
 * Everything else is refused before a request leaves this process: the
 * withdrawal, erasure, steward and export routes, the admin routes that
 * disable or delete a community, bootstrap, the public and Explore routes,
 * and the media upload sessions.
 *
 * Five allowed routes also look at the body. The run never changes the
 * visibility of the community, the login name or the email of the account,
 * anything but the role and the status of a user, or the consent state of a
 * speaker. A password reset is sent with an empty body only: it is one try
 * of a thing an admin may not do (reset their own password through the user
 * form), and an empty body changes nothing even where it is not refused.
 *
 * Nothing here prints. A refusal names the method and never the path.
 */
import { CookieJar, type Reply } from './client.js';

/** What a line of the output may say about one request. */
export interface CallInfo {
  method: string;
  /** The route with ":id" where the request had an id. */
  route: string;
  status?: number;
  /** A code the output knows (see real-user-report.ts), or "code". */
  code?: string;
}

export class RouteRefused extends Error {
  constructor(method: string) {
    super(`refused by the route allowlist (${method})`);
    this.name = 'RouteRefused';
  }
}

/** The server did not answer: a network error, a redirect or a timeout. */
export class NoAnswer extends Error {
  constructor() {
    super('no answer');
    this.name = 'NoAnswer';
  }
}

const ID = '([1-9]\\d{0,9})';
const FILE_ID =
  '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})';

const isObject = (body: unknown): body is Record<string, unknown> =>
  Boolean(body) && typeof body === 'object' && !Array.isArray(body);
const only = (keys: string[]) => (body: unknown) =>
  isObject(body) && Object.keys(body).every((key) => keys.includes(key));
const never = (keys: string[]) => (body: unknown) =>
  isObject(body) && Object.keys(body).every((key) => !keys.includes(key));

interface RouteRule {
  method: string;
  /** Matches the pathname; the query is never looked at. */
  pattern: RegExp;
  /** What the output may print for it. */
  route: string;
  /** A route with a body: true when the run may send this body. */
  body?: (body: unknown) => boolean;
}

const rule = (
  method: string,
  pattern: RegExp,
  route: string,
  body?: (body: unknown) => boolean
): RouteRule => ({ method, pattern, route, body });

const v2 = (path: string) => new RegExp(`^/v2${path}$`);

/**
 * Every route the run may call. Keep it closed: a new route comes in here,
 * with its method, and never by widening a pattern.
 */
export const ROUTES: readonly RouteRule[] = [
  rule('GET', /^\/health$/, '/health'),
  rule('POST', v2('/auth/prelogin'), '/v2/auth/prelogin'),
  rule('POST', v2('/auth/login'), '/v2/auth/login'),
  rule('POST', v2('/auth/logout'), '/v2/auth/logout'),
  rule('GET', v2('/auth/me'), '/v2/auth/me'),
  rule('PATCH', v2('/auth/me'), '/v2/auth/me', only(['displayName'])),
  rule('POST', v2('/auth/password'), '/v2/auth/password'),
  rule('POST', v2('/auth/recovery-codes'), '/v2/auth/recovery-codes'),
  rule('GET', v2('/community'), '/v2/community'),
  rule('PATCH', v2('/community'), '/v2/community', never(['visibility'])),
  rule('GET', v2('/community/map-config'), '/v2/community/map-config'),
  rule('PUT', v2('/community/map-config'), '/v2/community/map-config'),
  rule('GET', v2('/community/audit-entries'), '/v2/community/audit-entries'),
  rule('GET', v2('/stories'), '/v2/stories'),
  rule('POST', v2('/stories'), '/v2/stories'),
  rule('GET', v2(`/stories/${ID}`), '/v2/stories/:id'),
  rule('PATCH', v2(`/stories/${ID}`), '/v2/stories/:id'),
  rule('DELETE', v2(`/stories/${ID}`), '/v2/stories/:id'),
  rule('PUT', v2(`/stories/${ID}/places`), '/v2/stories/:id/places'),
  rule('PUT', v2(`/stories/${ID}/speakers`), '/v2/stories/:id/speakers'),
  rule(
    'POST',
    v2(`/stories/${ID}/external-links`),
    '/v2/stories/:id/external-links'
  ),
  rule(
    'DELETE',
    v2(`/stories/${ID}/external-links/${ID}`),
    '/v2/stories/:id/external-links/:id'
  ),
  rule('GET', v2('/places'), '/v2/places'),
  rule('POST', v2('/places'), '/v2/places'),
  rule('GET', v2(`/places/${ID}`), '/v2/places/:id'),
  rule('PATCH', v2(`/places/${ID}`), '/v2/places/:id'),
  rule('DELETE', v2(`/places/${ID}`), '/v2/places/:id'),
  rule('GET', v2('/speakers'), '/v2/speakers'),
  rule('POST', v2('/speakers'), '/v2/speakers'),
  rule('GET', v2(`/speakers/${ID}`), '/v2/speakers/:id'),
  rule('PATCH', v2(`/speakers/${ID}`), '/v2/speakers/:id', never(['status'])),
  rule('DELETE', v2(`/speakers/${ID}`), '/v2/speakers/:id'),
  rule('POST', v2('/media'), '/v2/media'),
  rule('GET', v2(`/media/${FILE_ID}`), '/v2/media/:id'),
  rule('GET', v2(`/media/${FILE_ID}/metadata`), '/v2/media/:id/metadata'),
  rule('DELETE', v2(`/media/${FILE_ID}`), '/v2/media/:id'),
  rule('POST', v2('/attachments'), '/v2/attachments'),
  rule('DELETE', v2(`/attachments/${ID}`), '/v2/attachments/:id'),
  rule('POST', v2('/imports/preview'), '/v2/imports/preview'),
  rule('GET', v2('/imports'), '/v2/imports'),
  rule('GET', v2(`/imports/${ID}`), '/v2/imports/:id'),
  rule('POST', v2(`/imports/${ID}/commit`), '/v2/imports/:id/commit'),
  rule('DELETE', v2(`/imports/${ID}`), '/v2/imports/:id'),
  rule('GET', v2('/users'), '/v2/users'),
  rule('POST', v2('/users'), '/v2/users'),
  rule('GET', v2(`/users/${ID}`), '/v2/users/:id'),
  rule('PATCH', v2(`/users/${ID}`), '/v2/users/:id', only(['role', 'status'])),
  rule('POST', v2(`/users/${ID}/login-codes`), '/v2/users/:id/login-codes'),
  rule(
    'POST',
    v2(`/users/${ID}/password-reset`),
    '/v2/users/:id/password-reset',
    (body) => isObject(body) && Object.keys(body).length === 0
  ),
  rule('GET', v2(`/users/${ID}/sessions`), '/v2/users/:id/sessions'),
];

/**
 * The route as the output may print it, or a RouteRefused: nothing of the
 * real path (ids, the community slug, a file id) comes back.
 */
export function allowedRoute(
  method: string,
  path: string,
  body?: unknown
): string {
  if (!/^[A-Z]+$/.test(method)) throw new RouteRefused(method);
  const refused = (): never => {
    throw new RouteRefused(method);
  };
  // A path, on this API only: never another address.
  if (!path.startsWith('/') || path.startsWith('//')) refused();
  let pathname: string;
  try {
    pathname = new URL(path, 'http://path.only').pathname;
  } catch {
    throw new RouteRefused(method);
  }
  for (const entry of ROUTES) {
    if (entry.method !== method || !entry.pattern.test(pathname)) continue;
    if (entry.body && !entry.body(body)) refused();
    return entry.route;
  }
  return refused();
}

export interface CallOptions {
  json?: unknown;
  form?: FormData;
  /** Raw request body (a media upload); the caller sets the content type. */
  rawBody?: Uint8Array;
  headers?: Record<string, string>;
  /** Send no cookie (the login page, a probe). */
  noCookie?: boolean;
}

/** What a media read gives back: the bytes are counted, never kept. */
export interface StreamReply {
  status: number;
  headers: Headers;
  bytes: number;
}

export interface SafeClientOptions {
  fetchImpl?: typeof fetch;
  /** Told about every request, after its answer: the output is made of this. */
  onCall?: (info: CallInfo) => void;
}

const KNOWN_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const ERROR_BODY_MAX = 65_536;
/** An answer to an ordinary request (a list of 100 stories is no larger). */
const REQUEST_TIMEOUT_MS = 60_000;
/** A media file read in full may be large and the line slow. */
const MEDIA_TIMEOUT_MS = 30 * 60_000;

/**
 * A session of the run: one cookie jar on one API. Every request passes
 * allowedRoute() first, follows no redirect, and waits a minute (half an
 * hour for a media file).
 */
export class SafeClient {
  readonly jar = new CookieJar();
  private readonly fetchImpl: typeof fetch;

  constructor(
    readonly baseUrl: string,
    private readonly options: SafeClientOptions = {}
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private prepare(
    method: string,
    path: string,
    body: unknown,
    options: { headers?: Record<string, string>; noCookie?: boolean }
  ) {
    const route = allowedRoute(method, path, body);
    const target = new URL(path, this.baseUrl);
    if (target.origin !== new URL(this.baseUrl).origin)
      throw new RouteRefused(method);
    const headers = new Headers(options.headers);
    const cookie = options.noCookie ? undefined : this.jar.header(target);
    if (cookie) headers.set('cookie', cookie);
    return { method, route, target, headers };
  }

  private async send(request: {
    method: string;
    target: URL;
    headers: Headers;
    body?: string | FormData | Uint8Array;
    timeoutMs?: number;
  }): Promise<Response> {
    try {
      return await this.fetchImpl(request.target, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(request.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
    } catch {
      // The text of a network error may hold anything: none of it is kept.
      throw new NoAnswer();
    }
  }

  /** Tells the output of a request and its answer. */
  private tell(
    method: string,
    route: string,
    status: number | undefined,
    json: unknown
  ): CallInfo {
    // A `code` is named only in an error answer. A success answer has codes
    // too (a one-time login code, a sheet of recovery codes): none of them
    // is ever told to the output.
    const raw =
      status !== undefined && status >= 400
        ? (json as { code?: unknown } | null)?.code
        : undefined;
    const info: CallInfo = {
      method,
      route,
      status,
      ...(typeof raw === 'string' && KNOWN_CODE.test(raw) ? { code: raw } : {}),
    };
    this.options.onCall?.(info);
    return info;
  }

  async request(
    method: string,
    path: string,
    options: CallOptions = {}
  ): Promise<Reply> {
    const { route, target, headers } = this.prepare(
      method,
      path,
      options.json,
      options
    );
    let body: string | FormData | Uint8Array | undefined;
    if (options.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(options.json);
    } else if (options.form) body = options.form;
    else if (options.rawBody) body = options.rawBody;
    const response = await this.send({ method, target, headers, body });
    this.jar.absorb(response.headers);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new NoAnswer();
    }
    const text = new TextDecoder().decode(bytes);
    let json: unknown = null;
    if (response.headers.get('content-type')?.includes('json') && text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    this.tell(method, route, response.status, json);
    return {
      status: response.status,
      headers: response.headers,
      json,
      text,
      bytes,
    };
  }

  /**
   * Reads a media file and counts its bytes; none is kept. Past
   * `atMostBytes` the read stops (a file is never larger than its record).
   */
  async stream(
    method: string,
    path: string,
    options: { headers?: Record<string, string>; atMostBytes: number }
  ): Promise<StreamReply> {
    const { route, target, headers } = this.prepare(
      method,
      path,
      undefined,
      options
    );
    const response = await this.send({
      method,
      target,
      headers,
      timeoutMs: MEDIA_TIMEOUT_MS,
    });
    this.jar.absorb(response.headers);
    const type = response.headers.get('content-type') ?? '';
    // An error is a small JSON body: read it for its code.
    const json =
      response.status >= 400 && type.toLowerCase().includes('json')
        ? await errorJson(response)
        : null;
    let bytes = 0;
    if (response.status < 400 && response.body) {
      try {
        bytes = await countBytes(response.body, options.atMostBytes);
      } catch {
        // The line went down or the read took too long: no text is kept.
        throw new NoAnswer();
      }
    }
    this.tell(method, route, response.status, json);
    return {
      status: response.status,
      headers: response.headers,
      bytes,
    };
  }
}

/** The bytes of a stream, counted; the stream is cancelled past `atMost`. */
async function countBytes(
  body: ReadableStream<Uint8Array>,
  atMost: number
): Promise<number> {
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > atMost) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return total;
}

/** The JSON of an error answer, or null; at most ERROR_BODY_MAX is read. */
async function errorJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > ERROR_BODY_MAX) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(concat(chunks, size));
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
