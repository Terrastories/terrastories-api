/**
 * The stand-in community and the run helpers of the tests of
 * scripts/walkthrough/real-user.ts: a server whose answers a test can take
 * away or replace, a line that drops, and a run as one role.
 */
import type { RequestHandler } from '../../../src/hono-app.js';
import {
  startLocalApp,
  type LocalApp,
} from '../../../scripts/walkthrough/local-app.js';
import { SafeClient } from '../../../scripts/walkthrough/real-user-client.js';
import {
  runRealUser,
  type Role,
  type RunOptions,
  type RunResult,
} from '../../../scripts/walkthrough/real-user-run.js';
import { signIn } from '../../../scripts/walkthrough/real-user-shared.js';
import {
  seedRealUser,
  type RealUserFixture,
  type SeedOptions,
} from './real-user-fixture.js';

export type StandIn = LocalApp & { extra: RealUserFixture };

/** One request as the stand-in sees it. */
export interface Call {
  method: string;
  path: string;
}

export type Match = (call: Call) => boolean;
/** The server itself: with the request of the test, or with its own. */
export type Through = (request?: Request) => Promise<Response>;
/** What the stand-in answers for one request. */
export type Answer = (
  call: Call,
  request: Request,
  through: Through
) => Promise<Response>;

export interface StandInOptions {
  adminRecoveryCode?: boolean;
  fixture?: SeedOptions;
  seen?: (call: Call) => void;
  /** A request that gets no further than the stand-in: it answers 500. */
  plant?: (call: Call) => boolean;
  /** What the server answers: itself, or something the test puts in its place. */
  answer?: Answer;
}

export async function standIn(options: StandInOptions = {}): Promise<StandIn> {
  return startLocalApp({
    adminRecoveryCode: options.adminRecoveryCode,
    seedExtra: (db, put, seeded) =>
      seedRealUser(db, put, seeded, options.fixture),
    wrapFetch: (handle: RequestHandler) => {
      const serve: RequestHandler = async (request) => {
        const call = callOf(request);
        options.seen?.(call);
        if (options.plant?.(call))
          return Response.json(
            { error: 'Service unavailable' },
            { status: 500 }
          );
        const through: Through = (changed) => handle(changed ?? request);
        return options.answer
          ? options.answer(call, request, through)
          : through();
      };
      return serve;
    },
  });
}

export const callOf = (request: Request): Call => ({
  method: request.method,
  path: new URL(request.url).pathname,
});

/** The requests with this method to this path. */
export const calling =
  (method: string, path: RegExp): Match =>
  (call) =>
    call.method === method && path.test(call.path);

/** True for the n-th request that `when` takes (the first is 1). */
export const nth = (when: Match, n: number): Match => {
  let taken = 0;
  return (call) => when(call) && ++taken === n;
};

/** True for the n-th request that `when` takes, and for every one after it. */
export const from = (when: Match, n: number): Match => {
  let taken = 0;
  return (call) => when(call) && ++taken >= n;
};

export async function runAs(
  app: StandIn,
  role: Role,
  more: Partial<RunOptions> = {}
): Promise<RunResult & { output: string }> {
  const lines: string[] = [];
  const account = app.extra.accounts[role];
  const result = await runRealUser({
    baseUrl: app.baseUrl,
    community: app.community,
    identifier: account.identifier,
    password: account.password,
    readOnly: false,
    ...more,
    // The output is kept whole, whatever the test also does with a line.
    onLine: (line) => {
      lines.push(line);
      more.onLine?.(line);
    },
  });
  return { ...result, output: lines.join('\n') };
}

/** The secrets of a stand-in that its fixture does not list. */
export const secrets = (app: StandIn): string[] => [
  app.admin.password,
  app.superAdmin.password,
  app.bootstrapSecret,
];

/** Whether the password the fixture gave the account still signs in. */
export async function typedPasswordStillWorks(
  app: StandIn,
  role: Role
): Promise<boolean> {
  const account = app.extra.accounts[role];
  const attempt = await signIn(
    undefined,
    new SafeClient(app.baseUrl),
    { identifier: account.identifier, community: app.community },
    account.password
  );
  return attempt?.reply.status === 200;
}

// ---- a write that loses its answer ----------------------------------------

/**
 * A fetch for a run whose line drops for the matching requests: after the
 * server answered (the work was done), or before the request left.
 */
function line(when: Match, reaches: boolean): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const drops = when({ method: init?.method ?? 'GET', path: url.pathname });
    if (drops && !reaches) throw new TypeError('line down');
    const response = await fetch(input, init);
    if (drops) throw new TypeError('line down');
    return response;
  };
}

export const lineDown = (when: Match): typeof fetch => line(when, true);
export const neverSent = (when: Match): typeof fetch => line(when, false);

/** Answers the matching requests with what `make` gives, not the server. */
export const instead =
  (
    when: Match,
    make: (through: Through) => Promise<Response> | Response
  ): Answer =>
  async (call, _request, through) =>
    when(call) ? make(through) : through();

/** The server does the work; then this is what comes back. */
export const stored =
  (answer: () => Response): ((through: Through) => Promise<Response>) =>
  async (through) => {
    await through();
    return answer();
  };

/** What a test adds to the stand-in and to the run for one scenario. */
export interface Scenario {
  server?: StandInOptions;
  run?: Partial<RunOptions>;
}

/**
 * How a write loses its answer after the server did the work: no status is
 * a line that drops, a status comes instead of the real answer.
 */
export const LOSSES: ReadonlyArray<[name: string, status: number | undefined]> =
  [
    ['no answer', undefined],
    ['a 500', 500],
    ['a 502 with html', 502],
  ];

export function lose(status: number | undefined, when: Match): Scenario {
  if (status === undefined) return { run: { fetch: lineDown(when) } };
  const page = () =>
    status === 502
      ? new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        })
      : Response.json({ error: 'Service unavailable' }, { status });
  return { server: { answer: instead(when, stored(page)) } };
}

/**
 * The line of a step whose request lost its answer; `call` is "METHOD
 * /route". `within` is what the step counts ("1 of 2") when it is about
 * more requests than this one.
 */
export function lostLine(
  say: string,
  call: string,
  status: number | undefined,
  within = ''
): string {
  const head = `${say}: failed (${within}`;
  return status === undefined
    ? `${head}no answer)`
    : `${head}${call} ${status})`;
}
