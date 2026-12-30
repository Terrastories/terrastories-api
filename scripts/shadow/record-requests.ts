/**
 * Shadow slice of Milestone 1 (#434): record the public Explore GET requests
 * that live V1 receives, from the Heroku router log on stdin.
 *
 *   heroku logs ... | npm run --silent shadow:record -- --output FILE [--append]
 *
 * This tool never calls Heroku or any server. It keeps time, path with query
 * and status; everything else (IP, host, request id) is dropped in memory.
 * Paths hold search words, so no input line is ever printed, not even in an
 * error. Operator guide: scripts/shadow/RECORD-REQUESTS.md
 */
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const HEADER = '{"format":"terrastories-shadow-requests","version":1}';

const USAGE = `Usage: heroku logs ... | record-requests --output FILE [--append] [--interval SECONDS]
  --output    file to create, outside any git repository
  --append    continue a file this tool created (after a restart)
  --interval  seconds between counter reports (default 60)`;

/** The five public routes of #428; the first group is the community slug. A
 * trailing slash or ".json" does not match. */
const PUBLIC_ROUTE =
  /^\/api\/communities(?:\/([^/]+)(?:\/stories(?:\/[0-9]+)?|\/places\/[0-9]+)?)?$/;

// V1 slugs are the community name with "_" for spaces, so they keep accents and
// punctuation: unreserved and sub-delimiter characters, or percent-encodings.
// No unencoded dot: Rails ends a route segment there (the format part starts).
// An encoded dot ("%2E") inside a slug is kept.
const SLUG = /^(?:[A-Za-z0-9_~!$&'()*+,;=-]|%[0-9A-Fa-f]{2})+$/;

function slugAllowed(slug: string): boolean {
  if (!SLUG.test(slug)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(slug);
  } catch {
    return false; // not UTF-8
  }
  return !/^\.\.?$|[/\\%?#\p{Cc}]/u.test(decoded);
}

// Query keys each route reads (docs/EXPLORE-ADAPTER.md), with the form of the
// value where it is fixed. Other values are free text typed by a visitor.
const TEXT = /^/;
const NUMBER = /^\d{0,16}$/;
const INDEX_KEYS = new Map([['search', TEXT]]);
const STORY_KEYS = new Map([
  ['limit', NUMBER],
  ['offset', NUMBER],
  ['sort_by', /^(created_at|title|updated_at)?$/],
  ['sort_dir', /^(asc|desc)?$/],
  // List filters are accepted as "key=" and "key[]=".
  ...Object.entries({
    places: NUMBER,
    speakers: NUMBER,
    region: TEXT,
    language: TEXT,
    topic: TEXT,
    type_of_place: TEXT,
    speaker_community: TEXT,
  }).flatMap(([key, form]): [string, RegExp][] => [
    [key, form],
    [`${key}[]`, form],
  ]),
]);

/**
 * Keys are compared as written, except "%5B%5D" for "[]". Any other encoding
 * of a key is refused, so nothing can pass under a disguised name.
 */
function queryAllowed(route: string, query: string): boolean {
  let keys = new Map<string, RegExp>();
  if (route === '/api/communities') keys = INDEX_KEYS;
  else if (/^\/api\/communities\/[^/]+\/stories$/.test(route))
    keys = STORY_KEYS;
  return query.split('&').every((pair) => {
    if (!pair) return true;
    const [name] = pair.split('=', 1);
    const form = keys.get(name.replace(/%5B%5D$/i, '[]'));
    return form !== undefined && form.test(pair.slice(name.length + 1));
  });
}

/**
 * Why a path with its query may not be stored, or undefined when it may. The
 * replay asks again before it sends a path.
 */
export function pathProblem(
  target: string
):
  | 'malformed'
  | 'redactedByHeroku'
  | 'badCommunityPath'
  | 'otherApiPath'
  | 'otherPath'
  | 'queryNotAllowed'
  | undefined {
  if (/[\x00-\x20\x7f\\#\u{fffd}]/u.test(target)) return 'malformed';
  // Set by the Heroku feature http-router-no-log-query.
  if (target.endsWith('?REDACTED')) return 'redactedByHeroku';
  const route = target.split('?', 1)[0];
  const found = PUBLIC_ROUTE.exec(route);
  if (!found || (found[1] !== undefined && !slugAllowed(found[1]))) {
    if (route.startsWith('/api/communities/')) return 'badCommunityPath';
    return route.startsWith('/api/') ? 'otherApiPath' : 'otherPath';
  }
  if (!queryAllowed(route, target.slice(route.length + 1))) {
    return 'queryNotAllowed';
  }
  return undefined;
}

/** A refusal whose message is safe to print: it never holds input. */
export class RecorderError extends Error {}

/** key=value fields of a router line, or undefined if any part is malformed. */
function parseFields(text: string): Map<string, string> | undefined {
  const fields = new Map<string, string>();
  const field = /([A-Za-z0-9_.-]+)=(?:"((?:[^"\\]|\\.)*)"|([^\s"]*))(?: +|$)/y;
  while (field.lastIndex < text.length) {
    const match = field.exec(text);
    if (!match || fields.has(match[1])) return undefined;
    fields.set(match[1], match[2] ?? match[3]);
  }
  return fields;
}

export type IgnoreReason =
  | 'notRouterLine'
  | 'methodNotGet'
  | 'otherApiPath'
  | 'otherPath'
  | 'redactedByHeroku'
  | 'queryNotAllowed'
  | 'badCommunityPath';

export type LineResult =
  | { kind: 'kept'; time: string; path: string; status: number }
  | { kind: 'ignored'; reason: IgnoreReason; time: string }
  | { kind: 'unparseable' };

const LOG_LINE =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)) ([\w-]+\[[^\]\s]*\]): (.*)$/;

export function parseLine(raw: string): LineResult {
  const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
  const match = LOG_LINE.exec(line);
  if (!match || Number.isNaN(Date.parse(match[1]))) {
    return { kind: 'unparseable' };
  }
  const [, time, source, message] = match;
  const ignored = (reason: IgnoreReason): LineResult => ({
    kind: 'ignored',
    reason,
    time,
  });
  if (source !== 'heroku[router]') return ignored('notRouterLine');

  const fields = parseFields(message);
  const method = fields?.get('method');
  const target = fields?.get('path');
  const status = fields?.get('status');
  // A cut-off or escaped value is not trusted: it would be replayed wrong.
  if (!method || !target || !/^[1-5]\d\d$/.test(status ?? '')) {
    return { kind: 'unparseable' };
  }
  const problem = pathProblem(target);
  if (problem === 'malformed') return { kind: 'unparseable' };
  if (method !== 'GET') return ignored('methodNotGet');
  if (problem) return ignored(problem);
  return { kind: 'kept', time, path: target, status: Number(status) };
}

function insideGitWorktree(directory: string): boolean {
  for (let current = directory; ; current = path.dirname(current)) {
    if (existsSync(path.join(current, '.git'))) return true;
    if (current === path.dirname(current)) return false;
  }
}

function writeLine(fd: number, line: string): void {
  const bytes = Buffer.from(line + '\n');
  for (let done = 0; done < bytes.length;) {
    done += writeSync(fd, bytes, done);
  }
}

interface Output {
  fd: number;
  stored: Set<string>;
  lastStored: number | undefined;
  partialLineRemoved: boolean;
}

/** One recorder per output file. Returns the function that removes the lock. */
function lockOutput(target: string): () => void {
  const lockFile = `${target}.lock`;
  let fd: number;
  try {
    fd = openSync(lockFile, 'wx', 0o600);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'EEXIST') {
      throw new RecorderError(
        `cannot create the lock file (${code ?? 'unknown'})`
      );
    }
    let holder = '';
    try {
      holder = readFileSync(lockFile, 'utf8').trim();
    } catch {
      // The message below works without the process id.
    }
    const who = /^\d+$/.test(holder)
      ? `process ${holder}`
      : 'an unknown process';
    throw new RecorderError(
      `--output is locked by ${who}. If that recorder is still running, stop it first. ` +
        'If not, remove the .lock file beside --output and run again ' +
        '(with --append if the output file exists).'
    );
  }
  writeLine(fd, String(process.pid));
  closeSync(fd);
  return () => rmSync(lockFile, { force: true });
}

export function openOutput(
  file: string,
  append: boolean
): Output & { unlock: () => void } {
  let directory: string;
  try {
    directory = realpathSync(path.dirname(path.resolve(file)));
  } catch {
    throw new RecorderError('the folder for --output does not exist');
  }
  if (insideGitWorktree(directory)) {
    throw new RecorderError(
      '--output is inside a git repository; choose a folder outside it'
    );
  }
  const target = path.join(directory, path.basename(file));
  const unlock = lockOutput(target);
  try {
    return { ...openTarget(target, append), unlock };
  } catch (error) {
    unlock();
    throw error;
  }
}

function openTarget(target: string, append: boolean): Output {
  const { O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDWR } =
    constants;
  const flags = O_RDWR | O_APPEND | O_NOFOLLOW | O_NONBLOCK;
  let fd: number;
  try {
    fd = openSync(target, append ? flags : flags | O_CREAT | O_EXCL, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new RecorderError(
        '--output already exists; add --append to continue it'
      );
    }
    if (code === 'ENOENT') {
      throw new RecorderError(
        '--append needs an existing file; leave it out to start'
      );
    }
    throw new RecorderError(`cannot open --output (${code ?? 'unknown'})`);
  }

  const output: Output = {
    fd,
    stored: new Set(),
    lastStored: undefined,
    partialLineRemoved: false,
  };
  if (!append) {
    fchmodSync(fd, 0o600);
    writeLine(fd, HEADER);
    return output;
  }

  const content = fstatSync(fd).isFile() ? readFileSync(fd) : Buffer.alloc(0);
  if (!content.toString('utf8').startsWith(HEADER + '\n')) {
    closeSync(fd);
    throw new RecorderError(
      'refusing to append: --output was not created by this tool'
    );
  }
  fchmodSync(fd, 0o600);
  const complete = content.lastIndexOf('\n') + 1;
  if (complete < content.length) {
    ftruncateSync(fd, complete);
    output.partialLineRemoved = true;
  }
  const lines = content.subarray(0, complete).toString('utf8').split('\n');
  for (const line of lines.slice(1)) {
    if (!line) continue;
    output.stored.add(line);
    let time = Number.NaN;
    try {
      time = Date.parse((JSON.parse(line) as { time: string }).time);
    } catch {
      // A damaged record is left as it is; the replay has to report it.
    }
    if (time > (output.lastStored ?? -Infinity)) output.lastStored = time;
  }
  return output;
}

export interface RecordOptions {
  input: Readable;
  file: string;
  append?: boolean;
  intervalSeconds?: number;
  log: (message: string) => void;
}

export async function record(options: RecordOptions): Promise<void> {
  const { input, log, append = false } = options;
  const output = openOutput(options.file, append);
  const counts = {
    seen: 0,
    kept: 0,
    alreadyStored: 0,
    unparseable: 0,
    logLossWarnings: 0,
    ignored: {
      notRouterLine: 0,
      methodNotGet: 0,
      otherApiPath: 0,
      otherPath: 0,
      redactedByHeroku: 0,
      queryNotAllowed: 0,
      badCommunityPath: 0,
    } satisfies Record<IgnoreReason, number>,
  };
  let gap = append ? 'unknown (no new log line yet)' : 'none (new file)';
  let waitingForGap = append;

  const report = (label: string): void => {
    const ignored = Object.entries(counts.ignored)
      .map(([reason, count]) => `${reason}=${count}`)
      .join(' ');
    log(
      `[${label}] seen=${counts.seen} kept=${counts.kept} ` +
        `alreadyStored=${counts.alreadyStored} unparseable=${counts.unparseable} ` +
        `logLossWarnings=${counts.logLossWarnings} ignored: ${ignored} | ` +
        `gap after restart: ${gap}`
    );
  };

  if (output.partialLineRemoved) {
    log('removed one incomplete last line from the file');
  }
  const timer = setInterval(
    () => report('running'),
    (options.intervalSeconds ?? 60) * 1000
  );

  try {
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      counts.seen += 1;
      // L10: a log drain overflowed. L11: this tail session overflowed.
      if (/Error L1[01]\b/.test(line)) counts.logLossWarnings += 1;
      const result = parseLine(line);
      if (result.kind === 'unparseable') {
        counts.unparseable += 1;
        continue;
      }
      if (waitingForGap) {
        waitingForGap = false;
        if (output.lastStored === undefined) {
          gap = 'unknown (the file had no records)';
        } else {
          const seconds = (Date.parse(result.time) - output.lastStored) / 1000;
          gap =
            seconds > 0
              ? `at most ${Math.ceil(seconds)}s may be missing (counted from the last stored request, so the real loss can be less)`
              : 'none (the log history overlaps the file)';
        }
      }
      if (result.kind === 'ignored') {
        counts.ignored[result.reason] += 1;
        continue;
      }
      const stored = JSON.stringify({
        time: result.time,
        path: result.path,
        status: result.status,
      });
      // Only records from before this restart: the log history repeats them.
      if (output.stored.has(stored)) {
        counts.alreadyStored += 1;
        continue;
      }
      writeLine(output.fd, stored);
      counts.kept += 1;
    }
  } finally {
    clearInterval(timer);
    closeSync(output.fd);
    output.unlock();
    report('final');
    log(
      'The counters cannot show lines that Heroku dropped or never sent, ' +
        'or requests made while this tool was not running.'
    );
    if (counts.seen === 0) {
      log('WARNING: no log lines arrived. Check the heroku command.');
    }
  }
}

async function main(args: string[]): Promise<number> {
  const log = (message: string): void => {
    process.stderr.write(`record-requests: ${message}\n`);
  };
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        output: { type: 'string' },
        append: { type: 'boolean' },
        interval: { type: 'string', default: '60' },
        help: { type: 'boolean' },
      },
    }));
  } catch {
    log(`bad arguments\n${USAGE}`);
    return 2;
  }
  const intervalSeconds = Number(values.interval);
  if (values.help || !values.output || !(intervalSeconds > 0)) {
    log(USAGE);
    return values.help ? 0 : 2;
  }
  if (process.stdin.isTTY) {
    log(`nothing is piped in\n${USAGE}`);
    return 2;
  }
  // Ctrl+C also stops "heroku logs", which closes the pipe. Read what is left,
  // then report. npm may deliver the signal twice, so later ones are ignored.
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      setTimeout(() => process.stdin.push(null), 1000).unref();
    });
  }
  try {
    await record({
      input: process.stdin,
      // npm runs scripts from the repository root, not from your folder.
      file: path.resolve(process.env.INIT_CWD ?? process.cwd(), values.output),
      append: values.append,
      intervalSeconds,
      log,
    });
    return 0;
  } catch (error) {
    // Only our own messages and error codes: other messages could hold input.
    log(
      error instanceof RecorderError
        ? error.message
        : `stopped by an error (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`
    );
    return 1;
  }
}

const entrypoint = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : undefined;
if (entrypoint !== undefined && import.meta.url === entrypoint) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
