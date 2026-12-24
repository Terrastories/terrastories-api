import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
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
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HEADER,
  parseLine,
  record,
} from '../../../scripts/shadow/record-requests.js';

const SCRIPT = path.resolve('scripts/shadow/record-requests.ts');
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
  '/api/communities/made-up/stories?limit=20&offset=0&sort_by=title&sort_dir=asc',
  '/api/communities/made-up/stories?places%5B%5D=3&speakers[]=4&places=5',
  '/api/communities/made-up/stories?region%5b%5d=a%20b&language[]=x&topic=y&type_of_place=z&speaker_community=',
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

const STORIES = '/api/communities/made-up/stories';

const REFUSED_QUERIES = [
  `/api/communities?access_token=${WORD}`,
  `/api/communities?search=a&${WORD}=1`,
  `/api/communities?search[]=${WORD}`,
  `/api/communities?limit=1&search=${WORD}`,
  `/api/communities/made-up?search=${WORD}`,
  `/api/communities/made-up/stories/42?token=${WORD}`,
  `/api/communities/made-up/places/7?token=${WORD}`,
  `/api/communities/stories?region=${WORD}`,
  `${STORIES}?search=${WORD}`,
  `${STORIES}?se%61rch=${WORD}`,
  `${STORIES}?r%65gion=${WORD}`,
  `${STORIES}?places%255B%255D=3`,
  `${STORIES}?places%=${WORD}`,
  `${STORIES}?limit[]=1`,
  `${STORIES}?limit=${WORD}`,
  `${STORIES}?offset=-1`,
  `${STORIES}?sort_by=${WORD}`,
  `${STORIES}?sort_dir=up`,
  `${STORIES}?places[]=${WORD}`,
  `${STORIES}?speakers=1;${WORD}`,
  `${STORIES}?region=a&token=${WORD}`,
];

// V1 slugs keep accents and punctuation; the client percent-encodes some.
const KEPT_SLUGS = [
  'a%C3%B1angu',
  'a%c3%b1angu',
  "o'neill,_(north)",
  'a!$&*+;=~b',
  'the_%22old%22_ones',
  '%E6%9D%91',
  'a%2Eb',
];

const BAD_SHAPES = [
  'a%2Fb',
  'a%5Cb',
  'a%5cb',
  'foo%3Ftoken=SECRET',
  'foo%3ftoken=SECRET',
  'a%23b',
  '100%25',
  'a%00',
  'a%0Ab',
  'a%7F',
  'a%C2%85',
  'a%C3',
  'a%ED%A0%80',
  '%C0%AF',
  'a%zz',
  'a%2',
  '%2E',
  '.%2e',
  '%2E%2E',
  'st.mary',
  'a:b',
  'a[b]',
  'añangu',
]
  .map((slug) => `/api/communities/${slug}/stories`)
  .concat([
    '/api/communities/st.mary',
    '/api/communities/made-up/places/%31',
    '/api/communities/',
  ]);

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

  it.each(
    KEPT_SLUGS.flatMap((slug) => [
      `/api/communities/${slug}`,
      `/api/communities/${slug}/stories?limit=1`,
      `/api/communities/${slug}/stories/4`,
      `/api/communities/${slug}/places/4`,
    ])
  )('keeps the V1 slug in %s', (request) => {
    expect(parseLine(line(request))).toMatchObject({
      kind: 'kept',
      path: request,
    });
  });

  it.each(BAD_SHAPES)('counts %s as a bad community path', (request) => {
    expect(parseLine(line(request))).toMatchObject({
      kind: 'ignored',
      reason: 'badCommunityPath',
    });
  });

  it.each(REFUSED_QUERIES)('does not allow the query of %s', (request) => {
    expect(parseLine(line(request))).toMatchObject({
      kind: 'ignored',
      reason: 'queryNotAllowed',
    });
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
      'seen=26 kept=8 alreadyStored=0 unparseable=1'
    );
    expect(messages.join('\n')).toContain(
      'notRouterLine=1 methodNotGet=1 otherApiPath=2 otherPath=3 redactedByHeroku=1 queryNotAllowed=0 badCommunityPath=9'
    );
  });

  it('counts a refused query without storing or printing it', async () => {
    await run(REFUSED_QUERIES.map((request) => line(request)));
    expect(records()).toEqual([]);
    expect(messages.join('\n')).toContain(
      `queryNotAllowed=${REFUSED_QUERIES.length}`
    );
    expectNoMarkers(messages.join('\n'), [WORD, 'token', 'search']);
  });

  it('counts the drain and tail overflow warnings of Heroku', async () => {
    const warning = (code: string) =>
      `2026-01-02T03:04:05+00:00 heroku[logplex]: Error ${code} (buffer overflow): 4 messages dropped`;
    await run([warning('L10'), warning('L11')]);
    expect(messages.join('\n')).toContain('logLossWarnings=2');
  });

  it('lets only one recorder write a file', async () => {
    const input = new PassThrough();
    const first = record({ input, file, log: () => {} });
    expect(readFileSync(`${file}.lock`, 'utf8')).toBe(`${process.pid}\n`);
    await expect(run([], true)).rejects.toThrow(
      `locked by process ${process.pid}`
    );
    input.end();
    await first;
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it('keeps a lock it did not create and says how to continue', async () => {
    writeFileSync(`${file}.lock`, `${WORD}\n`);
    const refused = run([]);
    await expect(refused).rejects.toThrow('remove the .lock file');
    await expect(refused).rejects.not.toThrow(WORD);
    expect(existsSync(`${file}.lock`)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'finishes cleanly on %s while the input is still open',
    async (signal) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', SCRIPT, '--output', file],
        { stdio: ['pipe', 'ignore', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      const closed = once(child, 'close');
      try {
        child.stdin.write(line('/api/communities') + '\n');
        await vi.waitFor(
          () => expect(readFileSync(file, 'utf8')).toContain('"status":200'),
          { timeout: 20_000, interval: 100 }
        );
        child.kill(signal);
        expect(await closed).toEqual([0, null]);
      } finally {
        child.kill('SIGKILL');
      }
      expect(stderr).toContain('[final] seen=1 kept=1');
      expect(existsSync(`${file}.lock`)).toBe(false);
    },
    30_000
  );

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
    expect(messages.join('\n')).toContain(
      'at most 30s may be missing (counted from the last stored request, so the real loss can be less)'
    );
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
    const input = [line(KEPT[1]), `broken ${IP} ${WORD}`].join('\n');
    const cli = () =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', SCRIPT, '--output', file],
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
