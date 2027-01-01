/**
 * One real account uses V2 as a person would (Milestone 1, check 5).
 *
 *   npm run walkthrough:user -- --base-url URL --community SLUG \
 *     [--refresh YYYYMMDD] [--codes-file PATH] [--read-only]
 *
 * The person types the login name and then the V1 password on the terminal,
 * the password without echo. Without a terminal they come from
 * WT_USER_IDENTIFIER and WT_USER_PASSWORD. They are never arguments.
 *
 * The command does everything the role of the account can do in the
 * interface, on a V2 test copy: it signs in with the migrated password,
 * reads, tries what the role may not do, changes only what it made itself
 * (every name starts with "qa-" and a random run id) and cleans up, also
 * after a failure or Ctrl+C. The run is in real-user-run.ts.
 *
 * The output is read by an agent. It holds only interaction ids, fixed
 * English text, routes with ":id", HTTP statuses, error codes, counts,
 * numeric ids, content types and yes/no: never a name, a title, a login
 * name, a search word, a file name, a password, a key, a cookie or a token.
 *
 * Target: an address on this machine (http://127.0.0.1, http://localhost,
 * http://[::1]), or a staging Worker with --refresh YYYYMMDD that passes the
 * checks redeem-super-admin.ts and smoke.sh --refresh use (the right
 * address, and the copy of that day). Everything else is refused before a
 * password is asked for.
 *
 * Exit 0 when nothing failed; 1 when a step failed or something is left
 * behind; 2 when it could not run. See docs/WALKTHROUGHS.md.
 */
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { GuardError, assertStagingUrl } from '../staging/guards.js';
import {
  REPO_ROOT,
  assertServesCopy,
  wranglerIn,
  type Wrangler,
} from '../staging/served-copy.js';
import { Interrupted } from './real-user-report.js';
import { runRealUser } from './real-user-run.js';

export interface ParsedArgs {
  baseUrl?: string;
  community: string;
  refresh?: string;
  codesFile?: string;
  readOnly: boolean;
  help: boolean;
}

/** The arguments were not understood. The message is the usage and nothing else. */
export class UsageError extends Error {}

const USAGE = `usage: npm run walkthrough:user -- --base-url URL [--community SLUG] [--refresh YYYYMMDD] [--codes-file PATH] [--read-only]
  --base-url URL       a V2 test copy: http://127.0.0.1, http://localhost or http://[::1], or a staging Worker (with --refresh)
  --community SLUG     the community of the account (default barbara)
  --refresh YYYYMMDD   the Worker at the address must serve the copy of that day
  --codes-file PATH    a new file for the recovery codes of an admin without codes (mode 0600)
  --read-only          change nothing (the first sign-in of a migrated account still upgrades its stored password)
The login name and the password are typed on the terminal, or come from WT_USER_IDENTIFIER and WT_USER_PASSWORD. They are never arguments.`;

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    community: 'barbara',
    readOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--'))
        throw new UsageError(USAGE);
      i += 1;
      return next;
    };
    if (arg === '--base-url') parsed.baseUrl = value();
    else if (arg === '--community') parsed.community = value();
    else if (arg === '--refresh') parsed.refresh = value();
    else if (arg === '--codes-file') parsed.codesFile = value();
    else if (arg === '--read-only') parsed.readOnly = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    // No other argument exists: a login name and a password are never
    // arguments, and an unknown one is not echoed (it may be a password).
    else throw new UsageError(USAGE);
  }
  return parsed;
}

export interface TargetInput {
  url: string | undefined;
  day: string | undefined;
  env: Record<string, string | undefined>;
  /** The repository: the config and the record of the deploy of the day are there. */
  root: string;
  /** Runs `wrangler <args>` (the tests answer without asking Cloudflare). */
  wrangler: Wrangler;
}

/**
 * The address to send a password to, or a refusal (one fixed sentence, never
 * the address): this machine over http, or a staging Worker that passes the
 * checks of redeem-super-admin.ts and of smoke.sh --refresh.
 */
export function assertTarget(input: TargetInput): string {
  const { url, day, env, root, wrangler } = input;
  if (!url) throw new GuardError('refused: --base-url is required');
  const onThisMachine = (): string | undefined => {
    try {
      assertStagingUrl(url, undefined, true);
    } catch {
      return undefined;
    }
    return new URL(url).origin;
  };
  const local = onThisMachine();
  if (day === undefined) {
    if (local) return local;
    throw new GuardError(
      'refused: without --refresh YYYYMMDD this command sends a password only to a rehearsal on this machine (http://127.0.0.1, http://localhost or http://[::1])'
    );
  }
  if (local)
    throw new GuardError(
      'refused: --refresh is not for an address on this machine'
    );
  if (!/^20\d{6}$/.test(day))
    throw new GuardError('refused: a refresh is named YYYYMMDD');
  try {
    assertStagingUrl(url, env.STAGING_ALLOW_HOST);
  } catch {
    throw new GuardError(
      'refused: --base-url is not a staging address (a terrastories-staging-* Worker)'
    );
  }
  try {
    return assertServesCopy({ root, day, url, env, wrangler });
  } catch (error) {
    // The check names the variable of the staging kit; this command has an option.
    throw new GuardError(
      error instanceof GuardError
        ? error.message.replace('STAGING_URL', '--base-url')
        : 'refused: the copy of that day could not be checked'
    );
  }
}

/** A terminal to type on. */
export interface Terminal {
  /** Asks something that is shown while it is typed. */
  ask(question: string): Promise<string>;
  /** Asks something that is not shown while it is typed. */
  askSecret(question: string): Promise<string>;
}

export interface TerminalIo {
  input: {
    isTTY?: boolean;
    on(event: 'data', listener: (chunk: Buffer) => void): unknown;
    off(event: 'data', listener: (chunk: Buffer) => void): unknown;
    resume(): unknown;
    pause(): unknown;
    setRawMode?(mode: boolean): unknown;
  };
  output: { write(text: string): unknown };
}

/**
 * The terminal of this process. Each answer is one line read character by
 * character, so a secret is never echoed and never buffered by a library.
 * Ctrl+C interrupts.
 */
export function terminalOf(
  input: TerminalIo['input'],
  output: TerminalIo['output']
): Terminal {
  const readLine = (echo: boolean): Promise<string> =>
    new Promise((resolve, reject) => {
      const decoder = new StringDecoder('utf8');
      let value = '';
      const finish = (error?: Error): void => {
        input.off('data', onData);
        input.setRawMode?.(false);
        input.pause();
        if (error) reject(error);
        else resolve(value);
      };
      const onData = (chunk: Buffer): void => {
        // A pasted character may be cut between two chunks: the decoder
        // waits for the rest of it.
        for (const typed of decoder.write(chunk)) {
          if (typed === '\r' || typed === '\n') {
            output.write('\n');
            finish();
            return;
          }
          if (typed === '\u0003') {
            output.write('\n');
            finish(new Interrupted());
            return;
          }
          if (typed === '\b' || typed === '\u007f') {
            value = value.slice(0, -1);
            if (echo) output.write('\b \b');
            continue;
          }
          if (typed < ' ') continue;
          value += typed;
          if (echo) output.write(typed);
        }
      };
      input.setRawMode?.(true);
      input.on('data', onData);
      input.resume();
    });
  return {
    ask: async (question) => {
      output.write(question);
      return (await readLine(true)).trim();
    },
    askSecret: async (question) => {
      output.write(question);
      return readLine(false);
    },
  };
}

/** The login name and then the password, typed on the terminal. */
export async function askOnTerminal(terminal: Terminal): Promise<{
  identifier: string;
  password: string;
}> {
  const identifier = await terminal.ask('Login name: ');
  const password = await terminal.askSecret('Password: ');
  return { identifier, password };
}

export interface MainDeps {
  /** A terminal to type on (default: stdin and stderr are both a terminal). */
  tty?: boolean;
  out?: (line: string) => void;
  err?: (line: string) => void;
  fetch?: typeof fetch;
  /** The repository (default: this one). */
  root?: string;
  /** Runs `wrangler <args>` for the check of the copy of the day. */
  wrangler?: Wrangler;
}

export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: MainDeps = {}
): Promise<number> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    const args = parseArgs(argv);
    if (args.help) {
      out(USAGE);
      return 0;
    }
    // Before anything is asked for.
    const root = deps.root ?? REPO_ROOT;
    const baseUrl = assertTarget({
      url: args.baseUrl,
      day: args.refresh,
      env,
      root,
      wrangler: deps.wrangler ?? wranglerIn(root, env),
    });
    const tty =
      deps.tty ??
      (Boolean(process.stdin.isTTY) && Boolean(process.stderr.isTTY));
    let credentials: { identifier: string; password: string };
    if (tty) {
      credentials = await askOnTerminal(
        terminalOf(
          process.stdin as unknown as TerminalIo['input'],
          process.stderr
        )
      );
    } else {
      const identifier = env.WT_USER_IDENTIFIER;
      const password = env.WT_USER_PASSWORD;
      if (!identifier || !password) {
        err(
          'no terminal: set WT_USER_IDENTIFIER and WT_USER_PASSWORD (a login name and a password are never arguments)'
        );
        return 2;
      }
      credentials = { identifier, password };
    }
    const control = { stopping: false };
    const onSignal = (signal: NodeJS.Signals): void => {
      if (control.stopping) {
        err(`${signal} again: the cleanup is running, one moment`);
        return;
      }
      control.stopping = true;
      err(`${signal}: no new step starts, the cleanup runs next`);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      const result = await runRealUser({
        baseUrl,
        community: args.community,
        identifier: credentials.identifier,
        password: credentials.password,
        readOnly: args.readOnly,
        codesFile: args.codesFile,
        fetch: deps.fetch,
        onLine: out,
        control,
      });
      return result.exitCode;
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  } catch (error) {
    // A refusal is one fixed sentence without a value. Any other error is
    // named without its text: that may hold anything.
    if (error instanceof GuardError || error instanceof UsageError)
      err(error.message);
    else if (error instanceof Interrupted)
      err('refused: interrupted before the password was typed');
    else err('could not run: an error inside this command');
    return 2;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
