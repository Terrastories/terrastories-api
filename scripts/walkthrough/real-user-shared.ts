/**
 * What the modules of `npm run walkthrough:user` share: the state of one
 * run, the request helpers and the sign-in. Nothing here prints.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs';
import { rawUpload, type Reply } from './client.js';
import {
  RAILS_BCRYPT_ALGORITHM,
  loginMaterial,
  type PreloginAnswer,
} from './kdf.js';
import type { SafeClient } from './real-user-client.js';
import {
  type Reason,
  type Report,
  type Step,
  type StepResult,
} from './real-user-report.js';

export type Role = 'viewer' | 'member' | 'editor' | 'admin';
export const ROLES: readonly Role[] = ['viewer', 'member', 'editor', 'admin'];

/** How many rows one page of a list has (the most the API gives). */
export const PAGE = 100;

/** Everything this run made on the API, so the cleanup can remove it. */
export interface Created {
  stories: number[];
  places: number[];
  speakers: number[];
  /** Media uploads, by file id. */
  files: string[];
  /** Import previews, by manifest id. */
  imports: number[];
  /** Accounts cannot be deleted: they are disabled. */
  users: Array<{ id: number; disabled: boolean }>;
}

export interface State {
  /** Names of this run start with it: "qa-" and a random id. */
  readonly runId: string;
  role?: Role;
  userId?: number;
  /** The session the run works with; none before the sign-in. */
  client?: SafeClient;
  signedIn: boolean;
  /** The password that signs in right now. */
  password: string;
  originalDisplayName: string | null;
  displayNameChanged: boolean;
  /** True from the first password change until the typed one is back. */
  passwordTouched: boolean;
  /** True once the password was changed at all (the summary says "put back"). */
  passwordEverChanged: boolean;
  created: Created;
  /** Counts read before anything was written. */
  start?: { stories: number; places: number; speakers: number };
}

export interface Ctx {
  readonly report: Report;
  readonly state: State;
  readonly community: string;
  readonly identifier: string;
  readonly readOnly: boolean;
  /** The password the person typed. */
  readonly typedPassword: string;
  /** A new session on the API; the output hears of each of its requests. */
  readonly newClient: () => SafeClient;
  /** The session of the run (after the sign-in). */
  readonly session: () => SafeClient;
}

/**
 * The recovery codes of the account, in a new file only that person can
 * read. The caller made sure nothing is at `path`: "wx" refuses a file that
 * appeared since, and nothing is ever overwritten.
 */
export function saveCodes(path: string, codes: readonly string[]): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, `${codes.join('\n')}\n`);
  } finally {
    closeSync(fd);
  }
}

export const newRunId = (): string => `qa-${randomBytes(5).toString('hex')}`;

/** The password of the account is not (surely) the typed one any more. */
export const passwordMoved = (state: State): void => {
  state.passwordTouched = true;
  state.passwordEverChanged = true;
};

/** A name of this run: it starts with the run id, so it can be found again. */
export const named = (ctx: Ctx, what: string): string =>
  `${ctx.state.runId} ${what}`;

// ---- reading answers ------------------------------------------------------

// A row of an answer; the run reads it and never prints it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export type Rows = Row[];

export const object = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : {};
export const rows = (value: unknown): Rows =>
  Array.isArray(value) ? value.map(object) : [];
export const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
export const text = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;
export const str = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
/** A value nested in an answer: at(reply.json, 'data', 'id'). */
export const at = (value: unknown, ...keys: string[]): unknown => {
  let node = value;
  for (const key of keys)
    node = node && typeof node === 'object' ? (node as Row)[key] : undefined;
  return node;
};

/** The rows of a list answer: `data` is the array, or holds it (`data.stories`). */
export const dataRows = (reply: Reply, where = 'data'): Rows =>
  rows(at(reply.json, ...where.split('.')));

/** Every page of a list, or the pages before the one that failed. */
export interface Pages {
  rows: Rows;
  /** What the first page says the whole list has. */
  total?: number;
  pages: number;
  ok: boolean;
  /** The answer of the first page (it holds more than rows: map points). */
  first?: Reply;
}

/**
 * Walks a list page by page; a page that is not a 200 ends the walk. The
 * story list keeps its rows under `data.stories`; every other list under
 * `data`.
 */
export async function pagesOf(
  s: Step,
  client: SafeClient,
  path: string,
  where = 'data'
): Promise<Pages> {
  const out: Rows = [];
  let total: number | undefined;
  let pages = 0;
  let first: Reply | undefined;
  for (let offset = 0; offset < 1_000_000; offset += PAGE) {
    s.check();
    const joiner = path.includes('?') ? '&' : '?';
    const reply = await client.request(
      'GET',
      `${path}${joiner}limit=${PAGE}&offset=${offset}`
    );
    if (!s.expect(reply, 200))
      return { rows: out, total, pages, ok: false, first };
    pages += 1;
    first ??= reply;
    const page = dataRows(reply, where);
    out.push(...page);
    total ??= num(at(reply.json, 'meta', 'total'));
    const more = at(reply.json, 'meta', 'hasNextPage');
    if (more === true || (more === undefined && page.length === PAGE)) continue;
    break;
  }
  return { rows: out, total, pages, ok: true, first };
}

/** The path of the story list, and where its rows are in the answer. */
export const STORIES = 'data.stories';

/** An id the path of a route can hold: a positive integer. */
export const idOf = (value: unknown): number | undefined => {
  const id = num(value);
  return id !== undefined && Number.isInteger(id) && id >= 1 ? id : undefined;
};

/** Equal as the API stores it: a primitive, an array, or an object of those. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const left = a as Row;
    const right = b as Row;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => same(left[key], right[key]))
    );
  }
  return false;
}

// ---- steps that depend on each other -------------------------------------

/**
 * Steps where each needs the one before. After one that failed or was not
 * possible, the rest says so instead of running.
 */
export class Chain {
  private why?: Reason;
  constructor(private readonly report: Report) {}

  /** A chain that continues a first step which already ran. */
  static after<T>(report: Report, first: StepResult<T>): Chain {
    const chain = new Chain(report);
    chain.why = whyOf(first);
    return chain;
  }

  async step<T>(
    id: string,
    say: string,
    body: (step: Step) => Promise<T>
  ): Promise<StepResult<T>> {
    const skip = this.why;
    const result = await this.report.step<T>(id, say, async (step) => {
      if (skip) {
        step.end.notPossible(skip);
        return undefined as T;
      }
      return body(step);
    });
    this.why ??= whyOf(result);
    return result;
  }
}

/** Why the steps after this one cannot run, when they cannot. */
function whyOf(result: StepResult<unknown>): Reason | undefined {
  if (result.outcome === 'failed') return 'an earlier step failed';
  if (result.outcome === 'not possible')
    return 'an earlier step was not possible';
  return undefined;
}

// ---- media ----------------------------------------------------------------

/** Uploads a file to private staging; the file id goes to what the run made. */
export async function upload(
  ctx: Ctx,
  s: Step,
  name: string,
  type: string,
  bytes: Uint8Array
): Promise<string | undefined> {
  const { path, rawBody, headers } = rawUpload({}, { name, type, bytes });
  const reply = await ctx.session().request('POST', path, {
    rawBody,
    headers,
  });
  if (!s.expect(reply, 201)) return undefined;
  const id = str(at(reply.json, 'data', 'id'));
  if (!id) {
    s.mismatch();
    return undefined;
  }
  ctx.state.created.files.push(id);
  return id;
}

export type Owner = 'story' | 'place' | 'speaker';

/** Binds a staged file to a record of this run. */
export async function attach(
  ctx: Ctx,
  s: Step,
  fileId: string,
  ownerType: Owner,
  ownerId: number,
  role: string,
  ordinal = 0
): Promise<number | undefined> {
  const reply = await ctx.session().request('POST', '/v2/attachments', {
    json: { fileId, ownerType, ownerId, role, ordinal },
  });
  if (!s.expect(reply, 201)) return undefined;
  const id = num(at(reply.json, 'data', 'id'));
  if (id === undefined) s.mismatch();
  return id;
}

// ---- signing in -----------------------------------------------------------

export interface SignIn {
  reply: Reply;
  /** The account still had its V1 (bcrypt) password. */
  migrated: boolean;
}

/**
 * The login page: prelogin, the stretching of the password in this process,
 * the form. The server gets a derived key, never the password. A migrated
 * account sends its bcrypt hash and the Argon2id material in one request.
 */
export async function signIn(
  s: Step | undefined,
  client: SafeClient,
  ctx: Pick<Ctx, 'identifier' | 'community'>,
  password: string,
  options: { deviceSession?: boolean } = {}
): Promise<SignIn | undefined> {
  const pre = await client.request('POST', '/v2/auth/prelogin', {
    json: { identifier: ctx.identifier, communitySlug: ctx.community },
    noCookie: true,
  });
  if (s && !s.expect(pre, 200)) return undefined;
  const answer = pre.json as PreloginAnswer | null;
  if (!answer || typeof answer.algorithm !== 'string') {
    s?.mismatch();
    return undefined;
  }
  const material = await loginMaterial(password, answer);
  const reply = await client.request('POST', '/v2/auth/login', {
    json: {
      identifier: ctx.identifier,
      communitySlug: ctx.community,
      derivedKey: material.derivedKey,
      ...(material.upgrade ? { upgrade: material.upgrade } : {}),
      ...(options.deviceSession ? { deviceSession: true } : {}),
    },
  });
  return {
    reply,
    migrated: answer.algorithm === RAILS_BCRYPT_ALGORITHM,
  };
}

/** The stretched current password, for a step-up. */
export async function currentKey(
  s: Step,
  ctx: Ctx,
  password: string
): Promise<string | undefined> {
  const pre = await ctx.session().request('POST', '/v2/auth/prelogin', {
    json: { identifier: ctx.identifier, communitySlug: ctx.community },
    noCookie: true,
  });
  if (!s.expect(pre, 200)) return undefined;
  const answer = pre.json as PreloginAnswer | null;
  if (!answer || typeof answer.algorithm !== 'string') {
    s.mismatch();
    return undefined;
  }
  return (await loginMaterial(password, answer)).derivedKey;
}

/** A password that is not the typed one, for the one deliberate failure. */
export function otherPassword(typed: string): string {
  for (;;) {
    const other = `qa-wrong-${randomBytes(12).toString('hex')}`;
    if (other !== typed) return other;
  }
}
