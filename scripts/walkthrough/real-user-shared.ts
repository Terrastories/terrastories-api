/**
 * What the modules of `npm run walkthrough:user` share: the state of one
 * run, the request helpers and the sign-in. Nothing here prints.
 *
 * A request that changes something is written down before it is sent (what
 * it may make: a password, a display name, a user, a story, a place, a
 * speaker, a file, an attachment, an import). Only a definite answer strikes
 * it out: a 2xx says it is there, a 4xx says it is not, and a 5xx, no answer
 * or an answer that cannot be read leaves it open, for the cleanup to find
 * out. A record is deleted only when its own name starts with the run id,
 * checked on the record itself just before the delete.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  openSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { rawUpload, type Reply } from './client.js';
import {
  RAILS_BCRYPT_ALGORITHM,
  loginMaterial,
  newVerifier,
  type PreloginAnswer,
} from './kdf.js';
import { NoAnswer, type SafeClient } from './real-user-client.js';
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

/** What a request that changes something may leave on the API. */
export type Made =
  'user' | 'story' | 'place' | 'speaker' | 'file' | 'attachment' | 'import';

/** A request that was sent, and whose answer did not say whether what it may make is there. */
export interface Open {
  readonly made: Made;
  /** An attachment: the record of this run it was to be bound to. */
  readonly on?: { owner: Owner; id: number };
}

export interface State {
  /** Names of this run start with it: "qa-" and a random id. */
  readonly runId: string;
  role?: Role;
  userId?: number;
  /** The session the run works with; none before the sign-in. */
  client?: SafeClient;
  signedIn: boolean;
  /**
   * The password the session works with, as far as the run knows: a guess
   * only while `passwordSure` is false.
   */
  password: string;
  /** False once a request about the password got no definite answer. */
  passwordSure: boolean;
  /** Every password the account may have now, the one to try first at the front. */
  passwords: string[];
  /** The random password the run changed to, or may have changed to. */
  random?: string;
  originalDisplayName: string | null;
  /** True while the display name may be the one of the run. */
  displayNameChanged: boolean;
  /**
   * True from the first password change, or the first one that may have
   * happened, until a new sign-in with the typed password has passed in the
   * cleanup.
   */
  passwordTouched: boolean;
  /** True once the password was changed at all (the summary says "put back"). */
  passwordEverChanged: boolean;
  created: Created;
  /** Requests that change something and whose answer left open what now exists. */
  open: Open[];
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
 * The file for the recovery codes of the account. It is made before the
 * codes are asked for (they are shown once), as a new file only that person
 * can read: "wx" refuses a file that is there, and nothing is ever
 * overwritten.
 */
export class CodesSheet {
  private fd: number | undefined;

  constructor(readonly path: string) {
    this.fd = openSync(path, 'wx', 0o600);
    fchmodSync(this.fd, 0o600);
  }

  /** The codes, once. `write` is what puts the text in the open file. */
  write(
    text: string,
    write: (fd: number, text: string) => void = writeSync
  ): void {
    const fd = this.take();
    try {
      write(fd, text);
    } finally {
      closeSync(fd);
    }
  }

  /** No code was kept: the file is of no use, so it goes. */
  drop(): void {
    const fd = this.fd;
    this.fd = undefined;
    if (fd !== undefined) closeSync(fd);
    unlinkSync(this.path);
  }

  /** The open file, the first time only. */
  private take(): number {
    const fd = this.fd;
    if (fd === undefined) throw new Error('the codes file is closed');
    this.fd = undefined;
    return fd;
  }
}

export const newRunId = (): string => `qa-${randomBytes(5).toString('hex')}`;

/** The password of the account is not the typed one any more, or may not be. */
export const passwordMoved = (state: State): void => {
  state.passwordTouched = true;
  state.passwordEverChanged = true;
};

/** The account has `password` now for sure: a sign-in with it passed, or a change answered. */
export const passwordIs = (state: State, password: string): void => {
  state.passwords = [password];
  state.password = password;
  state.passwordSure = true;
};

/**
 * A request about the password got no definite answer: the account may have
 * the typed password or the random one, and the typed one is tried first.
 */
export function passwordUnknown(
  ctx: Pick<Ctx, 'state' | 'typedPassword'>
): void {
  const { state } = ctx;
  passwordMoved(state);
  state.passwords = [
    ctx.typedPassword,
    ...(state.random ? [state.random] : []),
  ];
  state.password = ctx.typedPassword;
  state.passwordSure = false;
}

/** The API refused `password`: the account does not have it. */
export function passwordRefused(state: State, password: string): void {
  state.passwords = state.passwords.filter((one) => one !== password);
  if (state.password === password) state.passwordSure = false;
}

/**
 * Whether the API gives a display name back as it is. It trims what it is
 * given, refuses what is then empty or over 255 signs, and stores it in
 * composed form (`PATCH /v2/auth/me`). A migrated account may have a name
 * of another form: the run changes such a name not at all.
 */
export const keepsDisplayName = (name: string | null): boolean =>
  name === null ||
  (name !== '' &&
    name.length <= 255 &&
    name === name.trim() &&
    name === name.normalize('NFC'));

/** A name of this run: it starts with the run id, so it can be found again. */
export const named = (ctx: Ctx, what: string): string =>
  `${ctx.state.runId} ${what}`;

// ---- requests that change something ---------------------------------------

/**
 * A request that changes something. What it may make is written down before
 * the request is sent, and only a definite answer strikes it out: a 2xx
 * whose answer can be read says it is there, a 4xx says it is not, and a 5xx,
 * no answer or an answer that cannot be read leaves it open. The cleanup
 * finds out about what is left open. A 2xx is read with `readable`, which
 * also takes from the answer what was made (its id).
 */
export async function change(
  ctx: Pick<Ctx, 'state'>,
  made: Made,
  send: () => Promise<Reply>,
  readable: (reply: Reply) => boolean = () => true,
  on?: Open['on']
): Promise<Reply> {
  const open: Open = { made, ...(on ? { on } : {}) };
  ctx.state.open.push(open);
  const reply = await send();
  const { status } = reply;
  if (
    (status >= 200 && status < 300 && readable(reply)) ||
    (status >= 400 && status < 500)
  )
    ctx.state.open = ctx.state.open.filter((entry) => entry !== open);
  return reply;
}

/**
 * A request of the cleanup: one without an answer fails its step for that
 * record only (the step says "no answer") and never stops the step, so the
 * next record is still tried. Undefined when no answer came.
 */
export async function onItsOwn<T>(
  s: Step,
  request: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof NoAnswer)) throw error;
    s.end.crashed('no answer');
    return undefined;
  }
}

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

export type Owner = 'story' | 'place' | 'speaker';

/** Uploads a file to private staging; the file id goes to what the run made. */
export async function upload(
  ctx: Ctx,
  s: Step,
  name: string,
  type: string,
  bytes: Uint8Array
): Promise<string | undefined> {
  const { path, rawBody, headers } = rawUpload({}, { name, type, bytes });
  let fileId: string | undefined;
  const reply = await change(
    ctx,
    'file',
    () => ctx.session().request('POST', path, { rawBody, headers }),
    (answer) => {
      fileId = str(at(answer.json, 'data', 'id'));
      return fileId !== undefined;
    }
  );
  if (!s.expect(reply, 201)) return undefined;
  if (!fileId) {
    s.mismatch();
    return undefined;
  }
  ctx.state.created.files.push(fileId);
  return fileId;
}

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
  let id: number | undefined;
  const reply = await change(
    ctx,
    'attachment',
    () =>
      ctx.session().request('POST', '/v2/attachments', {
        json: { fileId, ownerType, ownerId, role, ordinal },
      }),
    (answer) => {
      id = num(at(answer.json, 'data', 'id'));
      return id !== undefined;
    },
    { owner: ownerType, id: ownerId }
  );
  if (!s.expect(reply, 201)) return undefined;
  if (id === undefined) s.mismatch();
  return id;
}

const RECORD = {
  stories: { field: 'title', page: '/v2/stories' },
  places: { field: 'name', page: '/v2/places' },
  speakers: { field: 'name', page: '/v2/speakers' },
} as const;

/** What the read of a record says: gone, this run's, another one's, or nothing sure. */
type Found = 'gone' | 'mine' | 'other' | 'unknown';

/**
 * A delete of a record of this run. The record itself is read first: it is
 * deleted only when its own name starts with the run id. One that is gone
 * already (404) counts. A refusal says the record is still there; a 5xx or
 * no answer does not say whether the delete was done, so the record is read
 * again.
 */
async function removeOwn(
  s: Step,
  read: () => Promise<Found>,
  send: () => Promise<Reply>
): Promise<boolean> {
  const first = await read();
  if (first === 'gone') return true;
  if (first === 'other') return s.that(false);
  if (first === 'unknown') return false;
  const reply = await onItsOwn(s, send);
  if (reply && s.expect(reply, [204, 404])) return true;
  if (reply && reply.status >= 400 && reply.status < 500) return false;
  return (await read()) === 'gone';
}

/** Deletes a story, a place or a speaker of this run (see removeOwn). */
export async function removeRecord(
  ctx: Ctx,
  s: Step,
  kind: keyof typeof RECORD,
  id: number
): Promise<boolean> {
  const session = ctx.session();
  const gone = await removeOwn(
    s,
    async () => {
      const reply = await onItsOwn(s, () =>
        session.request('GET', `${RECORD[kind].page}/${id}`)
      );
      if (!reply) return 'unknown';
      // A viewer or member also gets a 404 for a record they may not see.
      if (reply.status === 404) {
        const { role } = ctx.state;
        return role === 'editor' || role === 'admin' ? 'gone' : 'unknown';
      }
      if (!s.expect(reply, 200)) return 'unknown';
      const name = at(reply.json, 'data', RECORD[kind].field);
      return typeof name === 'string' && name.startsWith(ctx.state.runId)
        ? 'mine'
        : 'other';
    },
    () => session.request('DELETE', `${RECORD[kind].page}/${id}`)
  );
  if (gone)
    ctx.state.created[kind] = ctx.state.created[kind].filter((x) => x !== id);
  return gone;
}

/**
 * Deletes a file of this run. The file itself is read first: it is deleted
 * only when its own name starts with the run id. One that is gone already
 * (404, with the record it was bound to) counts.
 */
export async function removeFile(
  ctx: Ctx,
  s: Step,
  fileId: string
): Promise<boolean> {
  const session = ctx.session();
  const gone = await removeOwn(
    s,
    async () => {
      const reply = await onItsOwn(s, () =>
        session.request('GET', `/v2/media/${fileId}/metadata`)
      );
      if (!reply) return 'unknown';
      if (reply.status === 404) return 'gone';
      if (!s.expect(reply, 200)) return 'unknown';
      const name = at(reply.json, 'data', 'originalName');
      return typeof name === 'string' && name.startsWith(ctx.state.runId)
        ? 'mine'
        : 'other';
    },
    () => session.request('DELETE', `/v2/media/${fileId}`)
  );
  if (gone)
    ctx.state.created.files = ctx.state.created.files.filter(
      (x) => x !== fileId
    );
  return gone;
}

/**
 * Disables an account of this run. The account itself is read first: only
 * one whose own login name starts with the run id is disabled. One that is
 * disabled already counts; a change that got a 5xx or no answer is settled
 * by reading the account again.
 */
export async function disableUser(
  ctx: Ctx,
  s: Step,
  user: { id: number }
): Promise<boolean> {
  const session = ctx.session();
  const read = async (): Promise<Found> => {
    const reply = await onItsOwn(s, () =>
      session.request('GET', `/v2/users/${user.id}`)
    );
    if (!reply || !s.expect(reply, 200)) return 'unknown';
    const data = object(at(reply.json, 'data'));
    if (data.status === 'disabled') return 'gone';
    return typeof data.username === 'string' &&
      data.username.startsWith(ctx.state.runId)
      ? 'mine'
      : 'other';
  };
  const state = await read();
  if (state === 'gone') return true;
  if (state === 'other') return s.that(false);
  if (state === 'unknown') return false;
  const reply = await onItsOwn(s, () =>
    session.request('PATCH', `/v2/users/${user.id}`, {
      json: { status: 'disabled' },
    })
  );
  if (reply) {
    if (s.expect(reply, 200))
      return s.that(at(reply.json, 'data', 'status') === 'disabled');
    // A refusal says the account is as it was.
    if (reply.status >= 400 && reply.status < 500) return false;
  }
  // A 5xx or no answer is not the last word: the account is read again.
  return (await read()) === 'gone';
}

// ---- the own display name -------------------------------------------------

/** The display name the profile shows now; undefined when it could not be read. */
export async function readDisplayName(
  ctx: Ctx,
  s: Step
): Promise<string | null | undefined> {
  const reply = await onItsOwn(s, () =>
    ctx.session().request('GET', '/v2/auth/me')
  );
  if (!reply || !s.expect(reply, 200)) return undefined;
  const name = at(reply.json, 'user', 'displayName');
  return typeof name === 'string' || name === null ? name : undefined;
}

/**
 * Sends the original display name back. True when the answer says it is
 * stored again. Every other answer leaves the name open: it may still be
 * the one of the run, and the profile is read to find out.
 */
export async function sendDisplayNameBack(ctx: Ctx, s: Step): Promise<boolean> {
  const { originalDisplayName } = ctx.state;
  const reply = await onItsOwn(s, () =>
    ctx.session().request('PATCH', '/v2/auth/me', {
      json: { displayName: originalDisplayName },
    })
  );
  if (!reply || !s.expect(reply, 200)) return false;
  if (!s.that(at(reply.json, 'user', 'displayName') === originalDisplayName))
    return false;
  ctx.state.displayNameChanged = false;
  return true;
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

/** What a new sign-in with a password says. */
export type SignInOutcome = 'in' | 'refused' | 'unknown';

/**
 * A new session with `password`, which becomes the session of the run when
 * it signs in. 'in': the account has it, and the run knows it from here.
 * 'refused': the account does not have it. 'unknown': no answer said either.
 */
export async function signInNew(
  ctx: Ctx,
  s: Step,
  password: string
): Promise<SignInOutcome> {
  const client = ctx.newClient();
  let attempt: SignIn | undefined;
  try {
    attempt = await signIn(s, client, ctx, password);
  } catch (error) {
    if (!(error instanceof NoAnswer)) throw error;
    s.end.crashed('no answer');
  }
  if (!attempt) return 'unknown';
  if (s.expect(attempt.reply, 200)) {
    passwordIs(ctx.state, password);
    ctx.state.client = client;
    ctx.state.signedIn = true;
    return 'in';
  }
  if (attempt.reply.status === 401) {
    passwordRefused(ctx.state, password);
    return 'refused';
  }
  return 'unknown';
}

/**
 * Changes the password of the account to `next`, with the password the
 * session has. The answer says what is known afterwards: a 200 that the
 * account has `next`; a refusal that it still has the old one; and anything
 * else (a 5xx, no answer) that it may have either, the typed one first.
 */
export async function changePassword(
  ctx: Ctx,
  s: Step,
  next: string
): Promise<void> {
  const { state } = ctx;
  const key = await onItsOwn(s, () => currentKey(s, ctx, state.password));
  if (key === undefined) return;
  const verifier = await newVerifier(next);
  const reply = await onItsOwn(s, () =>
    ctx.session().request('POST', '/v2/auth/password', {
      json: { currentDerivedKey: key, ...verifier },
    })
  );
  if (!reply) return passwordUnknown(ctx);
  if (reply.status === 200) {
    passwordMoved(state);
    passwordIs(state, next);
  } else if (reply.status < 400 || reply.status >= 500) passwordUnknown(ctx);
  s.expect(reply, 200);
}

/**
 * Sends the typed password back (see changePassword for what the answer
 * says). A 200 is not the proof that the password is back: only a new
 * sign-in with the typed password is, and `passwordTouched` stays until
 * the cleanup has that.
 */
export async function sendPasswordBack(ctx: Ctx, s: Step): Promise<void> {
  const { state } = ctx;
  const key = await onItsOwn(s, () => currentKey(s, ctx, state.password));
  if (key === undefined) return;
  const verifier = await newVerifier(ctx.typedPassword);
  const reply = await onItsOwn(s, () =>
    ctx.session().request('POST', '/v2/auth/password', {
      json: { currentDerivedKey: key, ...verifier },
    })
  );
  if (!reply) return passwordUnknown(ctx);
  if (reply.status === 200) passwordIs(state, ctx.typedPassword);
  else if (reply.status < 400 || reply.status >= 500) passwordUnknown(ctx);
  s.expect(reply, 200);
}

/** A password that is not the typed one, for the one deliberate failure. */
export function otherPassword(typed: string): string {
  for (;;) {
    const other = `qa-wrong-${randomBytes(12).toString('hex')}`;
    if (other !== typed) return other;
  }
}
