/**
 * The run of `npm run walkthrough:user` (the command itself is
 * scripts/walkthrough/real-user.ts): one real account uses V2 as a person
 * with its role would. It signs in, reads everything the role may read,
 * tries what the role may not do, changes what the role may change (on
 * records of this run only), and cleans up in a finally: also after a
 * failure or Ctrl+C. What it prints goes through the line writer
 * (real-user-report.ts), so the output holds no community content.
 */
import { existsSync } from 'node:fs';
import type { Reply } from './client.js';
import { newVerifier } from './kdf.js';
import { SafeClient } from './real-user-client.js';
import {
  Interrupted,
  Report,
  type Noun,
  type Step,
  type Totals,
} from './real-user-report.js';
import { notAllowedPhase, readPhase } from './real-user-read.js';
import { writePhase } from './real-user-write.js';
import {
  ROLES,
  STORIES,
  at,
  currentKey,
  idOf,
  newRunId,
  num,
  object,
  otherPassword,
  pagesOf,
  saveCodes,
  signIn,
  text,
  type Ctx,
  type Role,
  type Row,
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
      await cleanup(ctx, left);
    } catch (error) {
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
  report.fixed(
    `password put back: ${state.passwordTouched ? 'NO' : state.passwordEverChanged ? 'yes' : 'not changed'}`
  );
  if (state.passwordTouched) {
    report.fixed(
      state.password === options.password
        ? 'PASSWORD NOT CONFIRMED: the password was put back but the sign-in check did not pass. Try the typed password first; then use a recovery code.'
        : 'PASSWORD NOT RESTORED: this account now has a password that was not kept. Use a recovery code, or wait for the next refresh of this copy.'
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
  const failed = totals.failed > 0 || left.unexpected.length > 0;
  report.fixed(
    `result: ${broken || couldNotRun ? 'could not run' : interrupted ? 'interrupted' : failed || state.passwordTouched ? 'failed' : 'done'}`
  );
  const exitCode =
    broken || couldNotRun || interrupted
      ? 2
      : failed || state.passwordTouched
        ? 1
        : 0;
  return {
    exitCode,
    failed: totals.failed,
    interrupted,
    role: state.role,
    totals,
  };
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
  await report.step('A06', 'sign in again', async (s) => {
    const attempt = await signIn(s, second, ctx, state.password, {
      deviceSession: true,
    });
    if (!attempt || !s.expect(attempt.reply, 200)) return;
    facts.upgraded = facts.migrated && !attempt.migrated;
    state.client = second;
    state.signedIn = true;
  });
  if (!state.signedIn) {
    report.fixed('could not sign in a second time');
    return undefined;
  }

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
    const again = await open();
    await report.step(
      'M01',
      'open the community page',
      declared(report, again, 200)
    );
    community =
      again?.status === 200 ? object(at(again.json, 'data')) : undefined;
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

/**
 * An admin without recovery codes is gated on every route but the auth one:
 * the run makes a sheet and writes it to the codes file. The codes are shown
 * once, so every check comes before the request that makes them.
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
  if (existsSync(options.codesFile)) {
    report.fixed(
      'refused: the codes file already exists. The codes are shown once, so this run makes no code and overwrites nothing. Run again with --codes-file and a path for a new file.'
    );
    return 'stopped';
  }
  let kept = false;
  await report.step('V07', 'make recovery codes', async (s) => {
    const key = await currentKey(s, ctx, state.password);
    if (key === undefined) return;
    const reply = await ctx
      .session()
      .request('POST', '/v2/auth/recovery-codes', {
        json: { currentDerivedKey: key },
      });
    if (!s.expect(reply, 201)) return;
    const codes = at(reply.json, 'data', 'codes');
    if (
      !Array.isArray(codes) ||
      codes.length === 0 ||
      !codes.every((code) => typeof code === 'string' && code.length >= 20)
    )
      return s.mismatch();
    saveCodes(options.codesFile!, codes as string[]);
    kept = true;
  });
  if (!kept) {
    report.fixed(
      'no recovery code was kept: the account may now hold codes that were not written. Run again with --codes-file and a path for a new file: that makes a new sheet.'
    );
    return 'stopped';
  }
  report.fixed(
    `recovery codes written to: ${options.codesFile}; keep this file, it is the only copy`
  );
  return 'ok';
}

/** A session that works now, or false. It tries the typed password too. */
async function liveSession(ctx: Ctx): Promise<boolean> {
  const { state } = ctx;
  if (state.client && state.signedIn) {
    try {
      const me = await state.client.request('GET', '/v2/auth/me');
      if (me.status === 200) return true;
    } catch {
      // Fall through: sign in again.
    }
    state.signedIn = false;
  }
  const passwords =
    state.password === ctx.typedPassword
      ? [state.password]
      : [state.password, ctx.typedPassword];
  for (const password of passwords) {
    const client = ctx.newClient();
    let attempt: { reply: Reply } | undefined;
    try {
      attempt = await signIn(undefined, client, ctx, password);
    } catch {
      continue;
    }
    if (attempt?.reply.status !== 200) continue;
    state.client = client;
    state.signedIn = true;
    state.password = password;
    return true;
  }
  return false;
}

/**
 * Everything the run has to undo, each part on its own (one failure never
 * stops the rest): the profile and the password first, then what the run
 * created, then the users (they are disabled, not deleted), then the counts.
 */
async function cleanup(ctx: Ctx, left: Left): Promise<void> {
  const { report, state } = ctx;
  // Ctrl+C asked for this: the cleanup is what it gets.
  report.stopping = false;
  report.halted = undefined;
  const created = state.created;
  const something =
    state.signedIn ||
    state.displayNameChanged ||
    state.passwordTouched ||
    created.stories.length > 0 ||
    created.places.length > 0 ||
    created.speakers.length > 0 ||
    created.files.length > 0 ||
    created.imports.length > 0 ||
    created.users.length > 0;
  if (!something) return;
  if (!(await liveSession(ctx))) {
    report.fixed(
      'cleanup could not sign in: nothing of this run was removed, and nothing was put back'
    );
    for (const id of [
      ...created.stories,
      ...created.places,
      ...created.speakers,
    ])
      left.miss(`record ${id} (the cleanup could not sign in)`);
    if (created.files.length > 0)
      left.miss(
        `${created.files.length} file${created.files.length === 1 ? '' : 's'} of this run (the cleanup could not sign in)`
      );
    for (const user of created.users)
      left.miss(
        `user ${user.id} (${user.disabled ? 'disabled' : 'STILL ACTIVE'}; the cleanup could not sign in)`
      );
    return;
  }

  // 1. the profile and the password, first
  if (state.displayNameChanged) {
    await report.task('put the display name back', async (s) => {
      const reply = await ctx.session().request('PATCH', '/v2/auth/me', {
        json: { displayName: state.originalDisplayName },
      });
      const back =
        s.expect(reply, 200) &&
        s.that(
          at(reply.json, 'user', 'displayName') === state.originalDisplayName
        );
      if (back) state.displayNameChanged = false;
    });
    if (state.displayNameChanged)
      left.miss(
        'the display name of the account (it now starts with the run id)'
      );
  }
  // The typed password signed in just now: it is the one on the account.
  if (state.passwordTouched && state.password === ctx.typedPassword)
    state.passwordTouched = false;
  if (state.passwordTouched) {
    const put = await report.task('put the password back', async (s) => {
      const key = await currentKey(s, ctx, state.password);
      if (key === undefined) return false;
      let reply: Reply | undefined;
      try {
        reply = await ctx.session().request('POST', '/v2/auth/password', {
          json: {
            currentDerivedKey: key,
            ...(await newVerifier(ctx.typedPassword)),
          },
        });
      } finally {
        // Without an answer the change may have been stored.
        if (!reply) state.password = ctx.typedPassword;
      }
      if (!s.expect(reply, 200)) return false;
      state.password = ctx.typedPassword;
      return true;
    });
    if (put.value === true || state.password === ctx.typedPassword) {
      await report.task('check the typed password', async (s) => {
        const fresh = ctx.newClient();
        const attempt = await signIn(s, fresh, ctx, ctx.typedPassword);
        if (attempt && s.expect(attempt.reply, 200)) {
          state.client = fresh;
          state.signedIn = true;
          state.passwordTouched = false;
        }
      });
    }
  }

  // 2. what the run created
  await report.task('delete what this run created', async (s) => {
    // A create may have succeeded before its step failed: what carries the
    // run id is this run's, whoever asks for it.
    const writer = state.role === 'editor' || state.role === 'admin';
    const byName = async (
      kind: 'stories' | 'places' | 'speakers',
      field: 'title' | 'name'
    ): Promise<void> => {
      const all = await pagesOf(
        s,
        ctx.session(),
        `/v2/${kind}?search=${encodeURIComponent(state.runId)}`,
        kind === 'stories' ? STORIES : 'data'
      );
      for (const row of all.rows)
        if (
          typeof row[field] === 'string' &&
          row[field].startsWith(state.runId) &&
          idOf(row.id) !== undefined &&
          !created[kind].includes(row.id)
        )
          created[kind].push(row.id);
    };
    if (writer) {
      await byName('stories', 'title');
      await byName('places', 'name');
      await byName('speakers', 'name');
    }
    const tally: Array<[Noun, number, number]> = [];
    const wipe = async (
      kind: 'stories' | 'speakers' | 'places',
      noun: Noun
    ): Promise<void> => {
      const ids = [...created[kind]];
      let failed = 0;
      for (const id of ids) {
        s.check();
        const reply = await ctx
          .session()
          .request('DELETE', `/v2/${kind}/${id}`);
        if (s.expect(reply, [204, 404]))
          created[kind] = created[kind].filter((x) => x !== id);
        else failed += 1;
      }
      tally.push([noun, ids.length, failed]);
    };
    await wipe('stories', 'story');
    await wipe('speakers', 'speaker');
    await wipe('places', 'place');
    let previews = 0;
    let previewsLeft = 0;
    for (const id of [...created.imports]) {
      s.check();
      const manifest = await ctx.session().request('GET', `/v2/imports/${id}`);
      if (manifest.status !== 200) continue;
      const status = at(manifest.json, 'data', 'status');
      if (status === 'committed') {
        left.keep(`import ${id} (an import record cannot be deleted)`);
        created.imports = created.imports.filter((x) => x !== id);
      } else if (status === 'previewed') {
        previews += 1;
        const reply = await ctx
          .session()
          .request('DELETE', `/v2/imports/${id}`);
        if (s.expect(reply, [200, 204]))
          created.imports = created.imports.filter((x) => x !== id);
        else previewsLeft += 1;
      }
    }
    const files = [...created.files];
    let filesLeft = 0;
    for (const fileId of files) {
      s.check();
      const reply = await ctx
        .session()
        .request('DELETE', `/v2/media/${fileId}`);
      if (s.expect(reply, [204, 404]))
        created.files = created.files.filter((x) => x !== fileId);
      else filesLeft += 1;
    }
    const order: Noun[] = ['story', 'place', 'speaker', 'file'];
    if (
      tally.some(([, , failed]) => failed > 0) ||
      previewsLeft > 0 ||
      filesLeft > 0
    ) {
      for (const [noun, tried, failed] of tally)
        if (failed > 0) s.of(noun, failed, tried);
      if (previewsLeft > 0) s.of('import', previewsLeft, previews);
      if (filesLeft > 0) s.of('file', filesLeft, files.length);
      s.end.failed();
    } else {
      for (const noun of order)
        s.of(
          noun,
          noun === 'file'
            ? files.length
            : (tally.find(([n]) => n === noun)?.[1] ?? 0)
        );
      if (previews > 0) s.of('import', previews);
    }
    for (const [kind, noun] of [
      ['stories', 'story'],
      ['places', 'place'],
      ['speakers', 'speaker'],
    ] as const)
      for (const id of created[kind]) left.miss(`${noun} ${id}`);
    if (previewsLeft > 0)
      left.miss(
        `${previewsLeft} import preview${previewsLeft === 1 ? '' : 's'} of this run`
      );
    if (filesLeft > 0)
      left.miss(
        `${filesLeft} file${filesLeft === 1 ? '' : 's'} of this run (a file has an id that is not a number, so it is not printed)`
      );
  });

  // 3. the users: there is no delete, so they are disabled
  if (created.users.length > 0) {
    await report.task('disable the users this run created', async (s) => {
      s.total(created.users.length);
      let good = 0;
      for (const user of created.users) {
        s.check();
        // Sent again for an account the run disabled already: one answer for both.
        const reply = await ctx
          .session()
          .request('PATCH', `/v2/users/${user.id}`, {
            json: { status: 'disabled' },
          });
        if (
          s.expect(reply, 200) &&
          at(reply.json, 'data', 'status') === 'disabled'
        )
          user.disabled = true;
        if (user.disabled) good += 1;
      }
      for (const user of created.users)
        if (user.disabled)
          left.keep(`user ${user.id} (disabled; a user cannot be deleted)`);
        else
          left.miss(`user ${user.id} (STILL ACTIVE: it could not be disabled)`);
      if (good < created.users.length)
        s.end.failed(created.users.length - good);
      else s.count(good, created.users.length);
    });
  }

  // 4. the counts, against the ones before the run
  await report.task('compare the counts', async (s) => {
    if (!state.start) return s.end.notPossible('no start count');
    let same = true;
    for (const [kind, noun] of [
      ['stories', 'story'],
      ['places', 'place'],
      ['speakers', 'speaker'],
    ] as const) {
      const reply = await ctx.session().request('GET', `/v2/${kind}?limit=1`);
      const total =
        reply.status === 200 ? num(at(reply.json, 'meta', 'total')) : undefined;
      s.of(noun, total ?? 0, state.start[kind]);
      if (total === undefined || total !== state.start[kind]) same = false;
    }
    if (!same) s.end.failed();
  });

  if (state.signedIn)
    await report.task('sign out', async (s) => {
      if (s.expect(await ctx.session().request('POST', '/v2/auth/logout'), 204))
        state.signedIn = false;
    });
}
