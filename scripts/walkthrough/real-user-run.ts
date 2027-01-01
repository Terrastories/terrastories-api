/**
 * The run of `npm run walkthrough:user` (the command itself is
 * scripts/walkthrough/real-user.ts): one real account uses V2 as a person
 * with its role would. It signs in, reads everything the role may read,
 * tries what the role may not do, changes what the role may change (on
 * records of this run only), and cleans up in a finally: also after a
 * failure or Ctrl+C. What it prints goes through the line writer
 * (real-user-report.ts), so the output holds no community content.
 *
 * The run ends with "done" only when every step is ok or says why it could
 * not run, the cleanup signed in, the counts were compared and are equal,
 * and nothing is left open: no password that was not proven to be the
 * typed one again, no display name, and no record that no answer settled.
 */
import {
  closeSync,
  fchmodSync,
  mkdtempSync,
  openSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Reply } from './client.js';
import { SafeClient } from './real-user-client.js';
import {
  Interrupted,
  Report,
  counted,
  type Noun,
  type Step,
  type Totals,
} from './real-user-report.js';
import { notAllowedPhase, readPhase } from './real-user-read.js';
import { writePhase } from './real-user-write.js';
import {
  ROLES,
  STORIES,
  CodesSheet,
  at,
  currentKey,
  disableUser,
  idOf,
  named,
  newRunId,
  num,
  object,
  onItsOwn,
  otherPassword,
  pagesOf,
  readDisplayName,
  removeFile,
  removeRecord,
  sendDisplayNameBack,
  sendPasswordBack,
  signIn,
  signInNew,
  text,
  type Created,
  type Ctx,
  type Made,
  type Role,
  type Row,
  type SignIn,
  type State,
} from './real-user-shared.js';

export type { Role } from './real-user-shared.js';

export interface RunOptions {
  baseUrl: string;
  community: string;
  identifier: string;
  password: string;
  readOnly: boolean;
  /** Where the recovery codes of an admin without codes go: a new file. */
  codesFile?: string;
  /** Puts the codes in the file opened for them (the default writes them there). */
  writeCodes?: (fd: number, text: string) => void;
  onLine?: (line: string) => void;
  /** Set to true to stop (Ctrl+C): no new step starts, the cleanup still runs. */
  control?: { stopping: boolean };
  /** The fetch of the run (the tests can refuse every request). */
  fetch?: typeof fetch;
}

export interface RunResult {
  /** 0 nothing failed; 1 a step failed or something is left behind; 2 it could not run. */
  exitCode: number;
  failed: number;
  interrupted: boolean;
  role?: Role;
  totals: Totals;
}

/** What is left on the copy when the run is over. */
class Left {
  /** What a run cannot remove by design: said, and not a failure. */
  readonly expected: string[] = [];
  /** What the run should have removed: a failure. */
  readonly unexpected: string[] = [];

  keep(text: string): void {
    this.expected.push(text);
  }
  miss(text: string): void {
    this.unexpected.push(text);
  }
}

/** How the counts ended, against the ones before the run. */
type Counts = 'not compared' | 'equal' | 'different';

/** How many sign-ins of the cleanup may fail: the API blocks an address after ten. */
const SIGN_IN_BUDGET = 4;

/** The file the random password of a run goes in when it could not be put back. */
const PASSWORD_FILE = 'walkthrough-user-password.txt';

const RECORDS = [
  ['stories', 'story', 'title'],
  ['places', 'place', 'name'],
  ['speakers', 'speaker', 'name'],
] as const;

/** A step for a request that was already made: the line shows that answer. */
const declared =
  (report: Report, reply: Reply | undefined, statuses: number | number[]) =>
  async (s: Step) => {
    if (report.last) s.saw(report.last);
    s.expect(reply, statuses);
  };

export async function runRealUser(options: RunOptions): Promise<RunResult> {
  const control = options.control ?? { stopping: false };
  const report = new Report(options.onLine ?? (() => undefined));
  report.halted = () => control.stopping;
  const state: State = {
    runId: newRunId(),
    signedIn: false,
    password: options.password,
    passwordSure: true,
    passwords: [options.password],
    originalDisplayName: null,
    displayNameChanged: false,
    passwordTouched: false,
    passwordEverChanged: false,
    created: {
      stories: [],
      places: [],
      speakers: [],
      files: [],
      imports: [],
      users: [],
    },
    open: [],
  };
  const ctx: Ctx = {
    report,
    state,
    community: options.community,
    identifier: options.identifier,
    readOnly: options.readOnly,
    typedPassword: options.password,
    newClient: () =>
      new SafeClient(options.baseUrl, {
        fetchImpl: options.fetch,
        onCall: (info) => report.note(info),
      }),
    session: () => {
      if (!state.client) throw new Error('no session');
      return state.client;
    },
  };
  const facts = {
    accepted: false,
    migrated: false,
    upgraded: false,
  };
  /** What the cleanup reached: "done" asks for all of it. */
  const reached = { signedIn: false, counts: 'not compared' as Counts };

  let couldNotRun = false;
  let interrupted = false;
  let broken = false;
  const left = new Left();
  try {
    const opened = await begin(ctx, options, facts);
    if (opened) {
      const reads = await readPhase(ctx, opened);
      state.start = reads.start;
      if (options.readOnly) {
        report.fixed(
          'not tried with --read-only: what the role may not do, and every change'
        );
      } else {
        await notAllowedPhase(ctx);
      }
      await writePhase(ctx, reads.mapConfig, opened);
    } else {
      couldNotRun = true;
    }
  } catch (error) {
    if (error instanceof Interrupted) interrupted = true;
    else {
      broken = true;
      report.fixed('the run stopped: a step broke inside this command');
    }
  } finally {
    try {
      await cleanup(ctx, left, reached);
    } catch {
      broken = true;
      report.fixed('the cleanup stopped: a step broke inside this command');
    }
  }

  // ---- the summary --------------------------------------------------------
  if (state.role) report.fixed(`role: ${state.role}`);
  report.fixed(
    `migrated V1 password accepted: ${facts.accepted ? 'yes' : 'no'}`
  );
  if (!facts.accepted) report.fixed('upgraded: not checked');
  else
    report.fixed(
      `upgraded: ${facts.upgraded ? 'yes' : facts.migrated ? 'no' : 'already'}`
    );
  // "yes" only after a new sign-in with the typed password passed in the
  // cleanup: until then the account may have the random password.
  report.fixed(
    `password put back: ${state.passwordTouched ? 'NO' : state.passwordEverChanged ? 'yes' : 'not changed'}`
  );
  if (state.passwordTouched) {
    const folder = state.random
      ? keepRandomPassword(options, state.random)
      : undefined;
    report.fixed(
      'PASSWORD NOT CONFIRMED: the typed password did not sign in at the end of this run. Try the typed password first, then the random one; a recovery code also works.'
    );
    report.fixed(
      folder
        ? `the random password is in a new file (mode 0600) in the folder ${folder}`
        : 'the random password could not be written to a file, so it is lost: use a recovery code, or wait for the next refresh of this copy'
    );
  }
  const { totals } = report;
  report.fixed(`steps ok: ${totals.ok}`);
  report.fixed(`failed: ${totals.failed}`);
  report.fixed(`not allowed for this role: ${totals.notAllowed}`);
  report.fixed(`not possible here: ${totals.notPossible}`);
  const behind = [...left.unexpected, ...left.expected];
  report.fixed(
    behind.length ? `left behind: ${behind.join(', ')}` : 'left behind: nothing'
  );
  if (interrupted) report.fixed('stopped: interrupted');
  const done =
    !broken &&
    !couldNotRun &&
    !interrupted &&
    totals.failed === 0 &&
    left.unexpected.length === 0 &&
    !state.passwordTouched &&
    !state.displayNameChanged &&
    state.open.length === 0 &&
    reached.signedIn &&
    reached.counts === 'equal';
  report.fixed(
    `result: ${broken || couldNotRun ? 'could not run' : interrupted ? 'interrupted' : done ? 'done' : 'failed'}`
  );
  // A password that was not put back is something left behind, also in a
  // run that was interrupted: it says so with 1.
  const exitCode =
    broken || couldNotRun
      ? 2
      : done
        ? 0
        : state.passwordTouched
          ? 1
          : interrupted
            ? 2
            : 1;
  return {
    exitCode,
    failed: totals.failed,
    interrupted,
    role: state.role,
    totals,
  };
}

/**
 * The random password of the run, in a new file only that person can read:
 * next to the codes file when one was given, else in a new folder of its
 * own. The folder, or undefined when it could not be written.
 */
function keepRandomPassword(
  options: RunOptions,
  random: string
): string | undefined {
  const folders = options.codesFile ? [dirname(options.codesFile)] : [];
  try {
    folders.push(mkdtempSync(join(tmpdir(), 'walkthrough-user-')));
  } catch {
    // Then only the folder of the codes file is left to try.
  }
  for (const folder of folders) {
    try {
      const fd = openSync(join(folder, PASSWORD_FILE), 'wx', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeSync(fd, `${random}\n`);
      } finally {
        closeSync(fd);
      }
      return folder;
    } catch {
      // Full, not there, or a file of that name is in the way: the next one.
    }
  }
  return undefined;
}

/**
 * Before anything else: the api answers, the password signs in (a wrong one
 * does not, once), the account has one of the four roles and is in the
 * community, and an admin without recovery codes gets a sheet. Returns what
 * `GET /v2/community` answered, or undefined when the run cannot go on.
 */
async function begin(
  ctx: Ctx,
  options: RunOptions,
  facts: { accepted: boolean; migrated: boolean; upgraded: boolean }
): Promise<Row | undefined> {
  const { report, state } = ctx;
  const health = await report.step('V20', 'reach the api', async (s) => {
    s.expect(await ctx.newClient().request('GET', '/health'), 200);
  });
  if (health.outcome !== 'ok') {
    report.fixed('could not reach the api: nothing else was sent');
    return undefined;
  }
  const page = await report.step('A05', 'open the login page', async (s) => {
    s.expect(
      await ctx.newClient().request('POST', '/v2/auth/prelogin', {
        json: { identifier: ctx.identifier, communitySlug: ctx.community },
        noCookie: true,
      }),
      200
    );
  });
  if (page.outcome !== 'ok') {
    report.fixed('could not open the login page: no password was sent');
    return undefined;
  }

  // One deliberate failure: the server blocks an address after ten.
  const stranger = ctx.newClient();
  await report.step('A06', 'submit a wrong password once', async (s) => {
    const attempt = await signIn(
      s,
      stranger,
      ctx,
      otherPassword(state.password)
    );
    if (!attempt) return;
    if (s.expect(attempt.reply, 401)) return;
    // A wrong password that signs in is a hole: that session ends at once.
    await stranger.request('POST', '/v2/auth/logout').catch(() => undefined);
  });

  const first = ctx.newClient();
  await report.step('A06', 'sign in with the v1 password', async (s) => {
    const attempt = await signIn(s, first, ctx, state.password);
    if (!attempt || !s.expect(attempt.reply, 200)) return;
    facts.accepted = true;
    facts.migrated = attempt.migrated;
    state.client = first;
    state.signedIn = true;
  });
  if (!state.signedIn) {
    report.fixed(
      'could not sign in: the password was not accepted, or the account is not on this copy'
    );
    return undefined;
  }

  await report.step('B05', 'sign out', async (s) => {
    if (s.expect(await first.request('POST', '/v2/auth/logout'), 204))
      state.signedIn = false;
  });

  // Again, with "remember this device": the second sign-in proves the first
  // one stored what it had to (an upgraded password is no longer bcrypt).
  const second = ctx.newClient();
  let again: SignIn | undefined;
  await report.step('A06', 'sign in again', async (s) => {
    again = await signIn(s, second, ctx, state.password, {
      deviceSession: true,
    });
    if (!again || !s.expect(again.reply, 200)) return;
    facts.upgraded = facts.migrated && !again.migrated;
    state.client = second;
    state.signedIn = true;
    // A V1 password accepted twice says the first sign-in stored nothing.
    s.that(!facts.migrated || !again.migrated);
  });
  if (!state.signedIn) {
    report.fixed('could not sign in a second time');
    return undefined;
  }
  if (facts.migrated && again?.migrated)
    report.fixed(
      'the stored password was not upgraded: the second sign-in was still with the V1 password'
    );

  await report.step('B01', 'read the own profile', async (s) => {
    const me = await ctx.session().request('GET', '/v2/auth/me');
    if (!s.expect(me, 200)) return;
    const user = object(at(me.json, 'user'));
    const role = text(user.role);
    const id = idOf(user.id);
    if (!role || !id) return s.mismatch();
    state.role = (ROLES as readonly string[]).includes(role)
      ? (role as Role)
      : undefined;
    state.userId = id;
    if (!state.role) s.mismatch();
  });
  if (!state.role) {
    report.fixed(
      'the account is not a community account of one of the four roles (viewer, member, editor, admin): nothing else was done'
    );
    return undefined;
  }

  let community: Row | undefined;
  const open = async (): Promise<Reply | undefined> => {
    try {
      return await ctx.session().request('GET', '/v2/community');
    } catch {
      return undefined;
    }
  };
  const firstPage = await open();
  const gated =
    state.role === 'admin' &&
    firstPage?.status === 403 &&
    at(firstPage.json, 'code') === 'recovery_codes_required';
  if (gated) {
    await report.step(
      'V08',
      'the gate for an admin without recovery codes',
      declared(report, firstPage, 403)
    );
    if ((await recoveryCodes(ctx, options)) !== 'ok') return undefined;
    const onceMore = await open();
    await report.step(
      'M01',
      'open the community page',
      declared(report, onceMore, 200)
    );
    community =
      onceMore?.status === 200 ? object(at(onceMore.json, 'data')) : undefined;
  } else {
    await report.step(
      'M01',
      'open the community page',
      declared(report, firstPage, 200)
    );
    community =
      firstPage?.status === 200
        ? object(at(firstPage.json, 'data'))
        : undefined;
  }
  if (!community) {
    report.fixed(
      'could not open the community page: nothing was read or changed'
    );
    return undefined;
  }
  if (text(community.slug) !== ctx.community) {
    report.fixed(
      'the account is not in the community given with --community: nothing was read or changed there'
    );
    return undefined;
  }
  return community;
}

/** The codes of the account are shown once: what the run knows about them when no sheet was kept. */
const CODES_LOST =
  'recovery codes LOST: the api made them, and nobody has them. Sign in as this account and make recovery codes again: the api then gives a new sheet and sets the old one aside. This command makes none on a next run, because the account has codes now.';
const CODES_NONE =
  'no recovery code was made: the account holds none. Run again with --codes-file and a path for a new file.';
const CODES_UNKNOWN =
  'recovery codes NOT KNOWN: the api gave no definite answer, so the account may hold codes that nobody has. Sign in as this account and make recovery codes, and keep that sheet: the api gives a new one and sets the old one aside.';

/**
 * An admin without recovery codes is gated on every route but the auth one:
 * the run makes a sheet and writes it to the codes file. The codes are
 * shown once, so the file is made before they are asked for, and when a
 * sheet was made and not kept the run says so and how a new one is got.
 */
async function recoveryCodes(
  ctx: Ctx,
  options: RunOptions
): Promise<'ok' | 'stopped'> {
  const { report, state } = ctx;
  if (ctx.readOnly) {
    await report.step('V07', 'make recovery codes', async (s) => {
      s.end.notPossible('--read-only');
    });
    report.fixed(
      'refused: this admin account has no recovery codes, so the api gates every read. Making them is a change, and this run is --read-only. Run again without --read-only and with --codes-file PATH.'
    );
    return 'stopped';
  }
  if (!options.codesFile) {
    report.fixed(
      'refused: this admin account has no recovery codes, so the api gates every read. The codes are shown once, so this run makes none without a place to keep them. Run again with --codes-file PATH (a new file).'
    );
    return 'stopped';
  }
  // The file first: nothing is asked for that has no place to go.
  let sheet: CodesSheet;
  try {
    sheet = new CodesSheet(options.codesFile);
  } catch (error) {
    report.fixed(
      (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? 'refused: the codes file already exists. The codes are shown once, so this run makes no code and overwrites nothing. Run again with --codes-file and a path for a new file.'
        : 'refused: the codes file could not be made. The codes are shown once, so this run makes no code before it has a file for them. Run again with --codes-file and a path for a new file, in a folder that is there.'
    );
    return 'stopped';
  }
  let kept = false;
  // `asked`: the request went out. `held`: the api said it made codes, or
  // the answer did not say that it made none.
  const known = { asked: false, held: false };
  try {
    await report.step('V07', 'make recovery codes', async (s) => {
      const key = await onItsOwn(s, () => currentKey(s, ctx, state.password));
      if (key === undefined) return;
      known.asked = true;
      const reply = await onItsOwn(s, () =>
        ctx.session().request('POST', '/v2/auth/recovery-codes', {
          json: { currentDerivedKey: key },
        })
      );
      if (!reply) return;
      // A refusal says that no code was made. Any other answer does not.
      if (reply.status >= 400 && reply.status < 500) {
        known.asked = false;
        return s.expect(reply, 201);
      }
      if (!s.expect(reply, 201)) return;
      known.held = true;
      const codes = at(reply.json, 'data', 'codes');
      if (
        !Array.isArray(codes) ||
        codes.length === 0 ||
        !codes.every((code) => typeof code === 'string' && code.length >= 20)
      )
        return s.mismatch();
      sheet.write(`${(codes as string[]).join('\n')}\n`, options.writeCodes);
      kept = true;
    });
    if (kept) {
      report.fixed(
        'recovery codes written to a new file (mode 0600); keep it, it is the only copy'
      );
      return 'ok';
    }
  } finally {
    // The file is of no use without the codes.
    if (!kept) sheet.drop();
  }
  if (!known.asked) {
    report.fixed(CODES_NONE);
    return 'stopped';
  }
  // The api may hold codes now. When the answer did not say, the profile does.
  if (!known.held) {
    const me = await ctx
      .session()
      .request('GET', '/v2/auth/me')
      .catch(() => undefined);
    const active =
      me?.status === 200
        ? at(me.json, 'user', 'recoveryCodesConfirmed')
        : undefined;
    report.fixed(
      active === true
        ? CODES_LOST
        : active === false
          ? CODES_NONE
          : CODES_UNKNOWN
    );
    return 'stopped';
  }
  report.fixed(CODES_LOST);
  return 'stopped';
}

/** The failed sign-ins of the cleanup. `over`: one gave the answer that there is no session. */
interface Attempts {
  count: number;
  over: boolean;
}

/**
 * The typed password is back only when a new session with it signed in.
 * When it did not: the account may have the typed password or the random
 * one, so that is found out first (the typed one first), and then the typed
 * one is sent back. Two rounds: the second is one more try after an answer
 * that said nothing.
 */
async function passwordBack(ctx: Ctx, attempts: Attempts): Promise<void> {
  const { report, state } = ctx;
  const typed = ctx.typedPassword;
  // The third round only checks what the second put-back did.
  for (let round = 0; round < 3 && state.passwordTouched; round += 1) {
    if (state.passwords.includes(typed)) {
      await report.task('check the typed password', async (s) => {
        if (attempts.count >= SIGN_IN_BUDGET) return s.end.failed();
        if ((await signInNew(ctx, s, typed)) === 'in') {
          state.passwordTouched = false;
          return;
        }
        attempts.count += 1;
        s.end.failed();
      });
      if (!state.passwordTouched) return;
    }
    if (round === 2) return;
    // A session with a password that is surely the one of the account.
    if (!(await liveSession(ctx, attempts, true)) || !state.passwordSure)
      return;
    await report.task('put the password back', async (s) => {
      await sendPasswordBack(ctx, s);
    });
  }
}

/**
 * A session for the cleanup: the one of the run when it still answers, else
 * a new sign-in, with the typed password first when the state is open. A
 * step-up with the password (`forStepUp`) also asks for a password that is
 * sure; reading and deleting do not. False when there is no session.
 */
async function liveSession(
  ctx: Ctx,
  attempts: Attempts,
  forStepUp = false
): Promise<boolean> {
  const { report, state } = ctx;
  let alive = false;
  if (state.signedIn && state.client) {
    try {
      alive = (await state.client.request('GET', '/v2/auth/me')).status === 200;
    } catch {
      // Gone: sign in again.
    }
    state.signedIn = alive;
  }
  if (alive && (!forStepUp || state.passwordSure)) return true;
  // No password is left to try, or one sign-in already said there is none:
  // the session of the run is all there is.
  if (state.passwords.length === 0 || attempts.over) return alive;
  // The password of the session is not sure (or the session is gone): a
  // new sign-in says which one the account has.
  const signed = await report.task('sign in again', async (s) => {
    for (const password of [...state.passwords]) {
      if (attempts.count >= SIGN_IN_BUDGET) break;
      s.check();
      if ((await signInNew(ctx, s, password)) === 'in') return true;
      attempts.count += 1;
    }
    s.end.failed();
  });
  attempts.over ||= signed.value !== true;
  // Without a sure password the session of the run still reads and deletes.
  return signed.value === true || alive;
}

/**
 * Everything the run has to undo, each record on its own (one failure or
 * one request without an answer never stops the rest): the password first,
 * then the display name, then what the run made (and what it may have made:
 * a request whose answer was lost), then the users (they are disabled, not
 * deleted), then the counts.
 */
async function cleanup(
  ctx: Ctx,
  left: Left,
  reached: { signedIn: boolean; counts: Counts }
): Promise<void> {
  const { report, state } = ctx;
  // Ctrl+C asked for this: the cleanup is what it gets.
  report.halted = undefined;
  const created = state.created;
  const something =
    state.signedIn ||
    state.passwordTouched ||
    state.displayNameChanged ||
    state.open.length > 0 ||
    created.stories.length > 0 ||
    created.places.length > 0 ||
    created.speakers.length > 0 ||
    created.files.length > 0 ||
    created.imports.length > 0 ||
    created.users.length > 0;
  // Nothing was ever signed in: nothing of this run is on the copy.
  if (!something) return;
  const attempts: Attempts = { count: 0, over: false };
  if (state.passwordTouched) await passwordBack(ctx, attempts);
  if (!(await liveSession(ctx, attempts))) {
    report.fixed(
      'cleanup could not sign in: nothing of this run was removed, and nothing was put back'
    );
    await report.task('compare the counts', async (s) => {
      s.end.notPossible('the cleanup could not sign in');
    });
    listLeft(ctx, left, { why: 'the cleanup could not sign in' });
    return;
  }
  reached.signedIn = true;

  // 1. the display name
  /** Whether the profile could be read at the end: else it is not known whether the name is back. */
  const name = { read: true };
  let sentBack = false;
  for (let round = 0; round < 3 && state.displayNameChanged; round += 1) {
    await report.task('put the display name back', async (s) => {
      const now = await readDisplayName(ctx, s);
      name.read = now !== undefined;
      if (now === undefined) return s.end.failed();
      if (now === state.originalDisplayName) state.displayNameChanged = false;
      // Another name than the one of the run is somebody else's change: it
      // is left alone.
      else if (!sentBack && now === named(ctx, 'name')) {
        sentBack = true;
        await sendDisplayNameBack(ctx, s);
      } else s.end.failed();
    });
  }

  // 2. what the run made, and may have made
  /** How each import record of this run ended, by id. */
  const ended = new Map<number, string>();
  await report.task('delete what this run created', async (s) => {
    const writer = state.role === 'editor' || state.role === 'admin';
    // What carries the run id is this run's, whoever asks for it: a create
    // may have been stored before its answer was lost. A role that cannot
    // write does not see every record, so only a writer's search settles
    // what was left open.
    const strike = (made: Made): void => {
      state.open = state.open.filter((entry) => entry.made !== made);
    };
    for (const [kind, noun, field] of RECORDS) {
      const all = await onItsOwn(s, () =>
        pagesOf(
          s,
          ctx.session(),
          `/v2/${kind}?search=${encodeURIComponent(state.runId)}`,
          kind === 'stories' ? STORIES : 'data'
        )
      );
      if (!all?.ok) continue;
      for (const row of all.rows) {
        const id = idOf(row.id);
        if (
          typeof row[field] === 'string' &&
          row[field].startsWith(state.runId) &&
          id !== undefined &&
          !created[kind].includes(id)
        )
          created[kind].push(id);
      }
      if (writer) strike(noun);
    }
    const tally: Array<[Noun, number, number]> = [];
    for (const [kind, noun] of RECORDS) {
      const ids = [...created[kind]];
      let failed = 0;
      for (const id of ids) {
        s.check();
        if (!(await removeRecord(ctx, s, kind, id))) failed += 1;
      }
      tally.push([noun, ids.length, failed]);
    }
    let previews = 0;
    let importsLeft = 0;
    // A preview whose answer was lost is in the list of the imports, under
    // the file name of this run.
    if (state.open.some((entry) => entry.made === 'import')) {
      const all = await onItsOwn(s, () =>
        pagesOf(s, ctx.session(), '/v2/imports')
      );
      if (all?.ok) {
        for (const row of all.rows) {
          const id = idOf(row.id);
          if (
            id !== undefined &&
            text(row.sourceFileName)?.startsWith(state.runId) &&
            !created.imports.includes(id)
          )
            created.imports.push(id);
        }
        strike('import');
      } else s.end.failed();
    }
    for (const id of [...created.imports]) {
      s.check();
      const manifest = await onItsOwn(s, () =>
        ctx.session().request('GET', `/v2/imports/${id}`)
      );
      const status = text(at(manifest?.json, 'data', 'status'));
      const mine = () =>
        text(at(manifest?.json, 'data', 'sourceFileName'))?.startsWith(
          state.runId
        ) === true;
      const end = (how: string): void => {
        created.imports = created.imports.filter((x) => x !== id);
        ended.set(id, how);
      };
      if (manifest?.status === 404) end('gone');
      else if (status === 'committed' && mine()) end('committed');
      else if (status === 'previewed' && mine()) {
        previews += 1;
        const reply = await onItsOwn(s, () =>
          ctx.session().request('DELETE', `/v2/imports/${id}`)
        );
        if (reply && s.expect(reply, [200, 204])) end('discarded');
        else {
          // The answer does not say it: the record does.
          const after = await onItsOwn(s, () =>
            ctx.session().request('GET', `/v2/imports/${id}`)
          );
          if (text(at(after?.json, 'data', 'status')) === 'discarded')
            end('discarded');
          else importsLeft += 1;
        }
      } else if ((status === 'discarded' || status === 'failed') && mine())
        end(status);
      else {
        importsLeft += 1;
        if (manifest && manifest.status !== 404) s.expect(manifest, 200);
      }
    }
    const files = [...created.files];
    let filesLeft = 0;
    for (const fileId of files) {
      s.check();
      if (!(await removeFile(ctx, s, fileId))) filesLeft += 1;
    }
    // An attachment whose answer was lost is gone with the record of this
    // run it was bound to.
    state.open = state.open.filter(
      (entry) =>
        !entry.on ||
        RECORDS.some(
          ([kind, noun]) =>
            noun === entry.on?.owner && created[kind].includes(entry.on.id)
        )
    );
    if (
      tally.some(([, , failed]) => failed > 0) ||
      importsLeft > 0 ||
      filesLeft > 0
    ) {
      for (const [noun, tried, failed] of tally)
        if (failed > 0) s.of(noun, failed, tried);
      if (importsLeft > 0) s.of('import', importsLeft, previews + importsLeft);
      if (filesLeft > 0) s.of('file', filesLeft, files.length);
      s.end.failed();
    } else {
      for (const noun of ['story', 'place', 'speaker', 'file'] as const)
        s.of(
          noun,
          noun === 'file'
            ? files.length
            : (tally.find(([n]) => n === noun)?.[1] ?? 0)
        );
      if (previews > 0) s.of('import', previews);
    }
  });

  // 3. the users: there is no delete, so they are disabled
  if (
    created.users.length > 0 ||
    state.open.some((entry) => entry.made === 'user')
  ) {
    await report.task('disable the users this run created', async (s) => {
      // An account whose answer was lost is in the list of the users, under
      // its login name of this run.
      if (state.open.some((entry) => entry.made === 'user')) {
        const all = await onItsOwn(s, () =>
          pagesOf(s, ctx.session(), '/v2/users')
        );
        if (all?.ok) {
          for (const row of all.rows) {
            const id = idOf(row.id);
            if (
              id !== undefined &&
              text(row.username)?.startsWith(state.runId) &&
              !created.users.some((user) => user.id === id)
            )
              created.users.push({ id, disabled: row.status === 'disabled' });
          }
          state.open = state.open.filter((entry) => entry.made !== 'user');
        } else s.end.failed();
      }
      s.total(created.users.length);
      let good = 0;
      for (const user of created.users) {
        s.check();
        // Read again also for an account the run disabled already: the
        // record itself says so.
        if (await disableUser(ctx, s, user)) {
          user.disabled = true;
          good += 1;
        }
      }
      if (good < created.users.length)
        s.end.failed(created.users.length - good);
      else s.count(good, created.users.length);
    });
  }

  // 4. the counts, against the ones before the run
  await report.task('compare the counts', async (s) => {
    if (!state.start) return s.end.notPossible('no start count');
    let same = true;
    for (const [kind, noun] of RECORDS) {
      const reply = await onItsOwn(s, () =>
        ctx.session().request('GET', `/v2/${kind}?limit=1`)
      );
      const total =
        reply?.status === 200
          ? num(at(reply.json, 'meta', 'total'))
          : undefined;
      s.of(noun, total ?? 0, state.start[kind]);
      if (total === undefined || total !== state.start[kind]) same = false;
    }
    reached.counts = same ? 'equal' : 'different';
    if (!same) s.end.failed();
  });

  listLeft(ctx, left, { ended, nameRead: name.read });

  if (state.signedIn)
    await report.task('sign out', async (s) => {
      const reply = await onItsOwn(s, () =>
        ctx.session().request('POST', '/v2/auth/logout')
      );
      if (reply && s.expect(reply, 204)) state.signedIn = false;
    });
}

/** What the cleanup found out beyond the state of the run. */
interface Learned {
  /** Set when the cleanup could not sign in: every entry then says so. */
  why?: string;
  /** How each import record of this run ended, by id. */
  ended?: Map<number, string>;
  /** False when the profile could not be read at the end. */
  nameRead?: boolean;
}

/**
 * What is left on the copy when the run is over, from what the run knows:
 * every record that was not confirmed gone, by kind and id, or as unknown
 * (its name starts with the run id) when no answer gave its id.
 */
function listLeft(ctx: Ctx, left: Left, learned: Learned = {}): void {
  const { state } = ctx;
  const created = state.created;
  const why = learned.why;
  const many = (n: number): string => (n === 1 ? '' : 's');
  // Each entry ends with its reason, between brackets, when there is one.
  const entry = (what: string, reason?: string): string => {
    const said = [...new Set([reason, why].filter(Boolean))].join('; ');
    return said ? `${what} (${said})` : what;
  };
  for (const [kind, noun] of RECORDS)
    for (const id of created[kind]) left.miss(entry(`${noun} ${id}`, why));
  if (created.files.length > 0)
    left.miss(
      entry(
        `${created.files.length} file${many(created.files.length)} of this run`,
        why ?? 'a file has an id that is not a number, so it is not printed'
      )
    );
  for (const id of created.imports)
    left.miss(entry(`import ${id}`, why ?? 'its end is not known'));
  for (const [id, how] of learned.ended ?? [])
    if (how !== 'gone')
      left.keep(
        how === 'committed'
          ? `import ${id} (an import record and its csv file cannot be deleted)`
          : `import ${id} (${how}; an import record and its csv file cannot be deleted)`
      );
  for (const user of created.users)
    if (user.disabled && !why)
      left.keep(`user ${user.id} (disabled; a user cannot be deleted)`);
    else
      left.miss(
        entry(
          `user ${user.id}`,
          user.disabled || why ? why : 'STILL ACTIVE: it could not be disabled'
        )
      );
  // What no answer gave the id of.
  const open = new Map<Made, number>();
  for (const entry of state.open)
    open.set(entry.made, (open.get(entry.made) ?? 0) + 1);
  for (const [made, count] of open) {
    const names = `unknown, name${many(count)} start${many(count) ? '' : 's'} with the run id`;
    if (made === 'file')
      left.miss(
        entry(
          `${counted('file', count)} ${names}`,
          why ?? 'the api lists no files'
        )
      );
    else if (made !== 'attachment')
      left.miss(
        entry(
          `${counted(made, count)} ${names}`,
          why ??
            (seesEveryRecord(state)
              ? 'the list could not be read'
              : `a ${state.role} cannot see every ${made}`)
        )
      );
  }
  for (const open of state.open)
    if (open.on)
      left.miss(
        entry(`1 attachment unknown on ${open.on.owner} ${open.on.id}`, why)
      );
  if (state.displayNameChanged)
    left.miss(
      entry(
        'the display name of the account',
        why ??
          (learned.nameRead === false
            ? 'not known to be back: it may start with the run id'
            : 'it now starts with the run id')
      )
    );
  if (state.passwordTouched)
    left.miss(
      entry(
        'the password of the account',
        why ?? 'it was not confirmed to be the typed one'
      )
    );
}

/** Whether the role of the account lists every story, place and speaker of the community. */
const seesEveryRecord = (state: State): boolean =>
  state.role === 'editor' || state.role === 'admin';
