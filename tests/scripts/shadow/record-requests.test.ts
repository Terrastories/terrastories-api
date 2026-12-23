import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HEADER,
  parseLine,
  record,
} from '../../../scripts/shadow/record-requests.js';

const IP = '203.0.113.77';
const HOST = 'marker-host.example.test';
const REQUEST_ID = 'marker-request-id-1234';
const WORD = 'markersearchword';

function line(
  request: string,
  { method = 'GET', second = 0, status = 200 } = {}
): string {
  const time = `2026-01-02T03:04:${String(second).padStart(2, '0')}.123456+00:00`;
  return `${time} heroku[router]: at=info method=${method} path="${request}" host=${HOST} request_id=${REQUEST_ID} fwd="${IP}" dyno=web.1 connect=0ms service=5ms status=${status} bytes=10 protocol=https`;
}

const KEPT = [
  '/api/communities',
  `/api/communities?search=${WORD}`,
  '/api/communities/made_up-1',
  '/api/communities/made-up/stories?page=2&sort_by=recent&places%5B%5D=3',
  '/api/communities/made-up/stories/42',
  '/api/communities/made-up/places/7',
];

const REFUSED = [
  '/api/../admin',
  '/api/communities/..',
  '/api/communities/../stories',
  '/api/communities/a%2F..%2Fb',
  '/api/communities%2Fmade-up',
  '/api/communities//stories',
  '/api/communities/made-up/',
  '/api/communities/made-up.json',
  '/api/communities/made-up/stories/abc',
  '/api/communities/made-up/places',
  '/api/communities/made-up/speakers/1',
  '//api/communities',
  '/API/communities',
  `/en/member/stories?search=${WORD}`,
];

let directory: string;
let file: string;
let messages: string[];

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'shadow-record-'));
  file = path.join(directory, 'requests.jsonl');
  messages = [];
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const run = (lines: string[], append = false, output = file) =>
  record({
    input: Readable.from([lines.join('\n')]),
    file: output,
    append,
    log: (message) => messages.push(message),
  });

const records = () =>
  readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((text) => JSON.parse(text) as Record<string, unknown>);

const expectNoMarkers = (text: string, markers: string[]) => {
  for (const marker of markers) expect(text).not.toContain(marker);
};

describe('parseLine', () => {
  it.each(KEPT)('keeps %s', (request) => {
    expect(parseLine(line(request))).toMatchObject({
      kind: 'kept',
      path: request,
      status: 200,
    });
  });

  it.each(REFUSED)('refuses %s', (request) => {
    expect(parseLine(line(request)).kind).toBe('ignored');
  });

  it('reads unquoted values and ignores terminal colours', () => {
    const plain = line('/api/communities').replace(/"/g, '');
    expect(parseLine(`\x1b[36m${plain}\x1b[0m`).kind).toBe('kept');
  });

  it('does not trust a cut-off or ambiguous line', () => {
    const whole = line(`/api/communities?search=${WORD}`);
    for (const broken of [
      whole.slice(0, whole.indexOf(WORD) + 3),
      whole.slice(0, whole.indexOf('status=') + 9),
      line('/api/communities?search=a" status=500 x="'),
      line('/api/communities?search=a\\"b'),
      'not a log line',
    ]) {
      expect(parseLine(broken)).toEqual({ kind: 'unparseable' });
    }
  });
});

describe('record', () => {
  it('stores only time, path and status, in a private file', async () => {
    await run([
      ...KEPT.map((request) => line(request)),
      ...REFUSED.map((request) => line(request)),
      line('/api/communities', { method: 'POST' }),
      line('/?REDACTED'),
      `2026-01-02T03:04:05+00:00 app[web.1]: Parameters ${WORD} ${IP}`,
      `garbage ${IP} ${WORD}`,
    ]);
    expect(records().map((entry) => entry.path)).toEqual(KEPT);
    expect(Object.keys(records()[0])).toEqual(['time', 'path', 'status']);
    expectNoMarkers(readFileSync(file, 'utf8'), [IP, HOST, REQUEST_ID]);
    expectNoMarkers(messages.join('\n'), [
      IP,
      HOST,
      REQUEST_ID,
      WORD,
      '/api/communities',
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(messages.join('\n')).toContain(
      'seen=24 kept=6 alreadyStored=0 unparseable=1'
    );
    expect(messages.join('\n')).toContain(
      'notRouterLine=1 methodNotGet=1 otherApiPath=11 otherPath=3 redactedByHeroku=1'
    );
  });

  it('resumes after a dropped connection with a partial last line', async () => {
    const first = line('/api/communities', { second: 1 });
    await run([first]);
    appendFileSync(file, '{"time":"2026-01-02T03:04:02');
    messages = [];
    await run([first, line('/api/communities/made-up', { second: 9 })], true);
    expect(records().map((entry) => entry.path)).toEqual([
      '/api/communities',
      '/api/communities/made-up',
    ]);
    expect(messages.join('\n')).toContain('removed one incomplete last line');
    expect(messages.join('\n')).toContain('kept=1 alreadyStored=1');
    expect(messages.join('\n')).toContain(
      'none (the log history overlaps the file)'
    );
  });

  it('reports the gap when the history does not reach the file', async () => {
    await run([line('/api/communities', { second: 1 })]);
    messages = [];
    await run([line('/other', { second: 31 })], true);
    expect(messages.join('\n')).toContain('up to 30s may be missing');
  });

  it('refuses to overwrite or to append to a file it did not make', async () => {
    writeFileSync(file, 'someone else\n');
    await expect(run([])).rejects.toThrow('already exists');
    await expect(run([], true)).rejects.toThrow('not created by this tool');
    expect(readFileSync(file, 'utf8')).toBe('someone else\n');
  });

  it('refuses a symlink and any place inside a git worktree', async () => {
    const real = path.join(directory, 'real.jsonl');
    writeFileSync(real, HEADER + '\n');
    symlinkSync(real, file);
    await expect(run([], true)).rejects.toThrow('cannot open');

    const repository = path.join(directory, 'repository');
    mkdirSync(path.join(repository, 'sub'), { recursive: true });
    writeFileSync(path.join(repository, '.git'), 'gitdir: elsewhere\n');
    symlinkSync(path.join(repository, 'sub'), path.join(directory, 'link'));
    for (const folder of ['repository', 'repository/sub', 'link']) {
      await expect(
        run([], false, path.join(directory, folder, 'out.jsonl'))
      ).rejects.toThrow('inside a git repository');
    }
  });

  it('never echoes input on the command line, even on errors', () => {
    const script = path.resolve('scripts/shadow/record-requests.ts');
    const input = [line(KEPT[1]), `broken ${IP} ${WORD}`].join('\n');
    const cli = () =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', script, '--output', file],
        { input, encoding: 'utf8' }
      );
    const started = cli();
    const refused = cli();
    expect(started.status).toBe(0);
    expect(refused.status).toBe(1);
    expect(started.stderr).toContain('kept=1');
    expectNoMarkers(
      started.stdout + started.stderr + refused.stdout + refused.stderr,
      [IP, WORD, HOST, REQUEST_ID]
    );
  });
});
