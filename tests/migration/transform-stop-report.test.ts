/**
 * M9 of the review of #490: a run that stops on the limits or on a MANUAL row
 * still writes migration-report.json, and says where. The source bundle is a
 * stand-in, so no PostgreSQL is needed.
 */
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { SourceRow } from '../../src/migration/v2/bundle-reader.js';
import {
  ManualReviewRequiredError,
  RepairsOverLimitError,
  transformRailsBundle,
} from '../../src/migration/v2/transform.js';
import { run as refresh } from '../../scripts/shadow/refresh.js';

const source = vi.hoisted(() => ({ tables: {} as Record<string, unknown[]> }));

vi.mock('../../src/migration/v2/bundle-reader.js', () => ({
  openVerifiedBundle: async (dir: string) => ({
    dir,
    manifestSha256: 'x',
    manifest: {
      complete: true,
      blobSelection: { mode: 'all', selectors: [], communities: [] },
      tables: {},
      blobs: [],
    },
    tableNames: Object.keys(source.tables).sort(),
    rows: (table: string) => source.tables[table] ?? [],
    close: () => undefined,
  }),
}));

const STAMP = '2024-01-02 03:04:05';
const SECRET = 'Secreto';

const communities: SourceRow[] = [
  {
    id: '1',
    name: SECRET,
    slug: 'one',
    description: null,
    public: 'true',
    locale: 'en',
    country: null,
    beta: 'false',
    created_at: STAMP,
    updated_at: STAMP,
  },
];
const story = (n: number, date: string | null, created = STAMP): SourceRow => ({
  id: String(n),
  title: SECRET,
  desc: null,
  language: 'en',
  permission_level: '0',
  community_id: '1',
  date_interviewed: date,
  interview_location_id: null,
  interviewer_id: null,
  topic: null,
  created_at: created,
  updated_at: STAMP,
});
const wrongDates = (n: number): SourceRow[] =>
  Array.from({ length: n }, (_empty, i) => story(100 + i, 'spring'));

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'stop-report-'));
});

interface StoppedReport {
  manual: Array<{ table: string; id: string; code: string }>;
  overLimit: unknown[];
  communities: Array<{ rows: Array<{ id: string }> }>;
}

/** The report of the stopped run, found by the path the message names. */
async function reportNamedIn(message: string): Promise<StoppedReport> {
  const path = /(\/\S+\/migration-report\.json)/.exec(message)?.[1];
  expect(path, message).toBeDefined();
  const text = await readFile(path!, 'utf8');
  expect(text).not.toContain(SECRET);
  return JSON.parse(text) as StoppedReport;
}

const stop = async (name: string, options = {}): Promise<Error> =>
  transformRailsBundle({
    bundleDir: work,
    outputDir: join(work, name),
    ...options,
  }).then(
    () => {
      throw new Error('the run did not stop');
    },
    (error: Error) => error
  );

describe('M9: a stopped run names its report', () => {
  it('on the limits, with the MANUAL rows too', async () => {
    source.tables = {
      communities,
      stories: [...wrongDates(21), story(9, null, 'yesterday')],
    };
    const error = await stop('over');
    expect(error).toBeInstanceOf(RepairsOverLimitError);
    expect(error.message).toContain('stories#9 timestamp_invalid');
    const report = await reportNamedIn(error.message);
    expect(report.overLimit).toHaveLength(1);
    expect(report.communities[0]?.rows).toHaveLength(21);
    expect(report.manual).toContainEqual({
      table: 'stories',
      id: '9',
      code: 'timestamp_invalid',
    });
    await expect(readdir(join(work, 'over'))).rejects.toThrow();
  });

  it('on a MANUAL row, and a second run of the same command works', async () => {
    source.tables = {
      communities,
      stories: [story(9, null, 'yesterday'), ...wrongDates(1)],
    };
    for (let n = 0; n < 2; n++) {
      const error = await stop('manual');
      expect(error).toBeInstanceOf(ManualReviewRequiredError);
      expect(error.message).toContain('stories#9 timestamp_invalid');
      const report = await reportNamedIn(error.message);
      expect(report.communities[0]?.rows.map((row) => row.id)).toEqual(['100']);
    }
  });

  it('is passed on by the refresh of the staging copy', async () => {
    source.tables = { communities, stories: wrongDates(21) };
    const bundle = join(work, 'bundle');
    await mkdir(bundle);
    await writeFile(join(bundle, 'file'), 'x');
    const printed: string[] = [];
    const code = await refresh(
      [
        'load',
        ...['--root', join(work, 'root')],
        ...['--bundle', bundle],
        ...['--captured-at', '2027-01-01T00:00:00Z'],
      ],
      (line) => printed.push(line)
    );
    expect(code, printed.join('\n')).toBe(1);
    const report = await reportNamedIn(printed.join('\n'));
    expect(report.overLimit).toHaveLength(1);
  });
});
