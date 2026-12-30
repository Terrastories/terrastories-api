/**
 * The accounts and the two signed-in sessions of the signed-in comparison
 * (#433). Sends GET requests, and POST only to sign in. A cookie goes back only
 * to the server that set it.
 *
 * V2 replaces a migrated Rails verifier at the account's first sign-in
 * (SPEC-V2 7), so use accounts made for this comparison, never a real person's.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { loginMaterial, type PreloginAnswer } from '../walkthrough/kdf.js';
import { checkUrl, RefusedError } from './crawl.js';
import {
  homePage,
  isId,
  isLoginPage,
  LayoutError,
  localPath,
  loginForm,
  SignedOutError,
  type HomePage,
} from './v1-pages.js';

export const ROLES = ['viewer', 'member', 'editor', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export interface Account {
  role: Role;
  /** Username or email, the same on both sides. */
  login: string;
  password: string;
  /** V2 needs it only when the email exists in several communities. */
  communitySlug?: string;
}

const FORMAT =
  'the accounts must be a JSON list with one {"role","login","password"} for each of ' +
  ROLES.join(', ');

export function parseAccounts(text: string): Account[] {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    throw new RefusedError(FORMAT);
  }
  const filled = (value: unknown) => typeof value === 'string' && value !== '';
  if (
    !Array.isArray(list) ||
    list.length !== ROLES.length ||
    !list.every(
      (a) =>
        filled(a?.login) &&
        filled(a?.password) &&
        (a.communitySlug === undefined || filled(a.communitySlug))
    ) ||
    !ROLES.every((role) => list.some((a) => a.role === role))
  )
    throw new RefusedError(FORMAT);
  return ROLES.map((role) => (list as Account[]).find((a) => a.role === role)!);
}

/** From SHADOW_ACCOUNTS, or from a file that only its owner can read. */
export async function readAccounts(
  path: string | undefined,
  env: string | undefined
): Promise<Account[]> {
  if (path === undefined) {
    if (!env)
      throw new RefusedError(
        'set SHADOW_ACCOUNTS or pass --accounts-file FILE'
      );
    return parseAccounts(env);
  }
  let handle;
  try {
    // Without O_NONBLOCK, opening a pipe waits for a writer.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new RefusedError('the accounts file cannot be read');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600)
      throw new RefusedError('the accounts file must have mode 600');
    return parseAccounts(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
}

export type Code =
  | 'network'
  | 'timeout'
  | 'redirect'
  | 'rate-limited'
  | 'server-error'
  | 'unexpected-status'
  | 'bad-json'
  | 'layout' // a page or answer without the parts it always has
  | 'signed-out'
  | 'sign-in'
  | 'wrong-role'
  | 'recovery-codes-required' // V2 serves this admin nothing before that step
  | 'wrong-origin' // a request to a server that was not given
  | 'paging'
  | 'media-origin'
  | 'media-unavailable'
  | 'ambiguous-birth' // a birth date in V1 that could name a birthplace
  | 'media-unidentified' // V1 shows a file without its address
  | 'nothing-compared';

export class ReadError extends Error {
  constructor(readonly code: Code) {
    super(code);
  }
}

/** Turns what a page reader throws into a code that is safe to print. */
export function codeOf(error: unknown): Code {
  if (error instanceof ReadError) return error.code;
  if (error instanceof SignedOutError) return 'signed-out';
  if (error instanceof LayoutError) return 'layout';
  // A redirect to an address this tool must not open.
  if (error instanceof RefusedError) return 'media-origin';
  throw error;
}

/** Refused: the server says this account may not see it, or it is not there. */
export type Read<T> = { status: number; refused: false; body: T } | Refusal;
export interface Refusal {
  status: number;
  refused: true;
}

export interface FileRead {
  status: number;
  type: string;
  /** Size and hash of the whole file, when asked for. */
  digest?: string;
}

interface Json {
  [key: string]: any;
}

const isLocal = (url: URL) =>
  /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);

export interface ClientOptions {
  base: string;
  timeoutMs: number;
  mediaOrigins?: string[];
  onRequest?: () => void;
}

/** One server as one account sees it. */
abstract class Client {
  readonly base: URL;
  private cookies = new Map<string, string>();
  private readonly mediaOrigins: string[];

  constructor(
    protected readonly account: Account,
    protected readonly options: ClientOptions
  ) {
    this.base = checkUrl(options.base);
    if (this.base.href !== this.base.origin + '/')
      throw new RefusedError(
        'a base URL must be only an origin, such as http://127.0.0.1:3300'
      );
    if (this.base.protocol !== 'https:' && !isLocal(this.base))
      throw new RefusedError(
        'signing in needs https, or a server on this machine'
      );
    this.mediaOrigins = (options.mediaOrigins ?? []).map(
      (value) => checkUrl(value).origin
    );
  }

  protected forget() {
    this.cookies.clear();
  }

  protected async send(
    address: string | URL,
    init: {
      method?: 'POST';
      headers?: Record<string, string>;
      body?: string;
    } = {},
    timeoutMs = this.options.timeoutMs
  ): Promise<Response> {
    // Joined as text: resolved against the base, "//api" would name a host.
    const url =
      typeof address === 'string'
        ? new URL(this.base.origin + address)
        : address;
    checkUrl(url.href);
    const own = url.origin === this.base.origin;
    if (!own && (init.method || !this.mediaOrigins.includes(url.origin)))
      throw new ReadError('wrong-origin');
    const cookie = [...this.cookies].map(([k, v]) => k + '=' + v).join('; ');
    this.options.onRequest?.();
    let response: Response;
    try {
      response = await fetch(url, {
        method: init.method ?? 'GET',
        redirect: 'manual',
        headers: {
          ...init.headers,
          ...(own && cookie ? { Cookie: cookie } : {}),
        },
        body: init.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw this.broken(error);
    }
    if (own)
      for (const line of response.headers.getSetCookie()) {
        const match = /^([^=;\s]+)=([^;]*)/.exec(line);
        if (match) this.cookies.set(match[1]!, match[2]!);
      }
    return response;
  }

  private broken(error: unknown) {
    return new ReadError(
      (error as Error).name === 'TimeoutError' ? 'timeout' : 'network'
    );
  }

  protected async text(response: Response): Promise<string> {
    try {
      return await response.text();
    } catch (error) {
      throw this.broken(error);
    }
  }

  /** Statuses that say nothing about what the account may see. */
  protected check(status: number) {
    if (status === 429) throw new ReadError('rate-limited');
    if (status >= 500) throw new ReadError('server-error');
  }

  /** Reads a file as this account, following redirects to the file store. */
  async file(address: string, whole: boolean): Promise<FileRead> {
    let url = new URL(address, this.base);
    for (let hop = 0; hop < 4; hop++) {
      if (
        url.origin !== this.base.origin &&
        !this.mediaOrigins.includes(url.origin)
      )
        throw new ReadError('media-origin');
      // Whole files may be large, so media gets a longer time limit.
      const response = await this.send(url, {}, this.options.timeoutMs * 20);
      const { status } = response;
      const location = response.headers.get('location');
      if (status >= 300 && status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, url);
        continue;
      }
      const type = (response.headers.get('content-type') ?? '')
        .split(';')[0]!
        .trim()
        .toLowerCase();
      if (!whole || status !== 200) {
        await response.body?.cancel();
        this.check(status);
        return { status, type };
      }
      const hash = createHash('sha256');
      let size = 0;
      try {
        for await (const chunk of response.body ?? []) {
          size += chunk.length;
          hash.update(chunk);
        }
      } catch (error) {
        throw this.broken(error);
      }
      return { status, type, digest: size + ':' + hash.digest('hex') };
    }
    throw new ReadError('redirect');
  }
}

export class V1Session extends Client {
  /** Path a redirect goes to, when it stays on V1. */
  private target(response: Response): string | undefined {
    const location = response.headers.get('location');
    return location &&
      URL.canParse(location, this.base.href) &&
      new URL(location, this.base).origin === this.base.origin
      ? localPath(location)
      : undefined;
  }

  /** Signs in anew: V1 ends a session after 30 minutes. */
  async signIn(): Promise<HomePage> {
    this.forget();
    const form = await this.send('/login');
    if (form.status !== 200) throw new ReadError('sign-in');
    const { action, token } = loginForm(await this.text(form));
    const answer = await this.send(action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        authenticity_token: token,
        'user[login]': this.account.login,
        'user[password]': this.account.password,
      }).toString(),
    });
    await answer.body?.cancel();
    this.check(answer.status);
    if (answer.status !== 302 || this.target(answer) !== '/')
      throw new ReadError('sign-in');
    // The home page says who is signed in.
    const home = await this.page('/home');
    if (home.refused) throw new ReadError('sign-in');
    const read = homePage(home.body);
    if (read.role !== this.account.role) throw new ReadError('wrong-role');
    return read;
  }

  async page(path: string): Promise<Read<string>> {
    const response = await this.send(path, {
      headers: { Accept: 'text/html' },
    });
    const { status } = response;
    const body = await this.text(response);
    this.check(status);
    if (status === 200) {
      if (isLoginPage(body)) throw new ReadError('signed-out');
      return { status, refused: false, body };
    }
    if (status === 302) {
      const to = this.target(response);
      // dashboard/base_controller.rb: not found and not authorized.
      if (to === '/member' && path.startsWith('/member/'))
        return { status, refused: true };
      throw new ReadError(to === '/login' ? 'signed-out' : 'redirect');
    }
    // The /member routes exist only for a signed-in account, so this 404 does
    // not say that the record is hidden (config/routes.rb).
    if (status === 404) throw new ReadError('signed-out');
    throw new ReadError('unexpected-status');
  }
}

const V2_PAGE = 100;
const V2_MAX_PAGES = 1000;

export class V2Session extends Client {
  /** Returns the id of the account's community. */
  async signIn(): Promise<number> {
    this.forget();
    const { login, password, communitySlug } = this.account;
    const who = {
      identifier: login,
      ...(communitySlug ? { communitySlug } : {}),
    };
    const kdf = await this.post('/v2/auth/prelogin', who);
    let material;
    try {
      material = await loginMaterial(password, kdf as PreloginAnswer);
    } catch {
      throw new ReadError('sign-in');
    }
    const answer = await this.post('/v2/auth/login', { ...who, ...material });
    if (answer.user?.role !== this.account.role)
      throw new ReadError('wrong-role');
    const { communityId } = answer.user;
    if (!isId(communityId)) throw new ReadError('layout');
    return communityId;
  }

  private async post(path: string, body: unknown): Promise<Json> {
    const response = await this.send(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await this.text(response);
    this.check(response.status);
    if (response.status !== 200) throw new ReadError('sign-in');
    return this.parse(text);
  }

  private parse(text: string): Json {
    try {
      const body = JSON.parse(text) as unknown;
      if (typeof body === 'object' && body !== null) return body;
    } catch {
      // Reported below, without the parser's message.
    }
    throw new ReadError('bad-json');
  }

  async json(path: string): Promise<Read<Json>> {
    const response = await this.send(path, {
      headers: { Accept: 'application/json' },
    });
    const { status } = response;
    const text = await this.text(response);
    this.check(status);
    if (status === 401) throw new ReadError('signed-out');
    if (status === 403 && text.includes('"recovery_codes_required"'))
      throw new ReadError('recovery-codes-required');
    if (status === 403 || status === 404) return { status, refused: true };
    if (status !== 200) throw new ReadError('unexpected-status');
    const { data, meta } = this.parse(text);
    if (typeof data !== 'object' || data === null)
      throw new ReadError('layout');
    return { status, refused: false, body: { data, meta } };
  }

  /** Every row of a list, over all its pages. */
  async list(
    kind: 'stories' | 'places' | 'speakers',
    query: Record<string, string> = {}
  ): Promise<Read<{ rows: Json[]; points: Json[] }>> {
    const rows = new Map<number, Json>();
    let points: Json[] = [];
    let total: number | undefined;
    for (let page = 0; page < V2_MAX_PAGES; page++) {
      const params = new URLSearchParams({
        ...query,
        limit: String(V2_PAGE),
        offset: String(page * V2_PAGE),
      });
      const read = await this.json('/v2/' + kind + '?' + params);
      if (read.refused) return read;
      const { data, meta } = read.body;
      const list: unknown = kind === 'stories' ? data.stories : data;
      if (
        !Array.isArray(list) ||
        !list.every((row) => isId(row?.id)) ||
        typeof meta?.total !== 'number' ||
        typeof meta.hasNextPage !== 'boolean' ||
        (kind === 'stories' && !Array.isArray(data.points))
      )
        throw new ReadError('layout');
      const before = rows.size;
      for (const row of list as Json[]) rows.set(row.id, row);
      points = data.points ?? points;
      total ??= meta.total as number;
      // Each page must be the one asked for, with new rows only, and the pages
      // must end exactly at the total that the first one states.
      if (
        meta.total !== total ||
        meta.limit !== V2_PAGE ||
        meta.offset !== page * V2_PAGE ||
        rows.size !== before + list.length ||
        meta.hasNextPage !== rows.size < total ||
        (list.length === 0 && meta.hasNextPage) ||
        rows.size > total
      )
        throw new ReadError('paging');
      if (meta.hasNextPage) continue;
      return {
        status: 200,
        refused: false,
        body: { rows: [...rows.values()], points },
      };
    }
    throw new ReadError('paging');
  }
}
