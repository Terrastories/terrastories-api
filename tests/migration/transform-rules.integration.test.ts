/**
 * The rules of #490 through the whole pipeline: a PostgreSQL source is
 * captured, transformed without --allow-manual, loaded into Node + SQLite,
 * Workers + D1 and Node + PostgreSQL, and served by the real app. The rules
 * one by one, with in-memory bundles, are in transform-rules.test.ts.
 */
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import {
  ManualReviewRequiredError,
  RepairsOverLimitError,
  transformRailsBundle,
  type TransformManifest,
} from '../../src/migration/v2/transform.js';
import {
  fixtureDir,
  loadFixtureSql,
  withIsolatedRailsDatabase,
} from './pg-test-helper.js';
import {
  d1Target,
  ORIGIN,
  postgresTarget,
  sqliteTarget,
  type Target,
} from './serving-targets.js';

const sourceUrl = process.env.RAILS_MIGRATION_TEST_DATABASE_URL;
const describeWithPostgres = sourceUrl ? describe : describe.skip;

/** The fixture without the three rows that still stop a full run. */
const WITHOUT_STOPS = [
  'DELETE FROM communities WHERE id = 12',
  'DELETE FROM users WHERE id = 201',
  "DELETE FROM flipper_gates WHERE feature_key = 'custom_pilot_flag'",
  'DELETE FROM flipper_features WHERE id = 97',
];

/**
 * The real case: a public story whose interview date has five digits, with two
 * media (one attachment each), a place and a speaker, and three links to rows
 * that are surely absent. Then a story, a speaker and a required timestamp of
 * a year below 100.
 */
const REAL_CASE = `
  INSERT INTO stories(id, title, "desc", created_at, updated_at, permission_level,
    date_interviewed, language, interview_location_id, interviewer_id, community_id)
  VALUES
    (39, 'Secreto story of five digits', '<p>Interviewed long ago</p>',
      '2020-05-09 00:00:00', '2024-05-09 00:00:00', 0, '12019-01-01 00:00:00',
      'Portuguese', 50, 40, 10),
    (38, 'Secreto story of the year nineteen', NULL,
      '2020-05-08 00:00:00', '2024-05-08 00:00:00', 0, '0019-05-06 10:20:30',
      'Portuguese', NULL, NULL, 10),
    (37, 'Secreto story of the year forty-four', NULL,
      '0044-03-15 01:02:03', '2024-05-07 00:00:00', 0, NULL,
      'Portuguese', NULL, NULL, 10);
  INSERT INTO places_stories(id, story_id, place_id) VALUES
    (10, 39, 50),
    (11, 39, 9998),
    (12, 9997, 51);
  INSERT INTO speaker_stories(id, speaker_id, story_id) VALUES
    (10, 41, 39),
    (11, 9996, 39),
    (12, 44, 38);
  INSERT INTO media(id, story_id, created_at, updated_at) VALUES
    (74, 39, '2020-06-04 00:00:00', '2024-06-04 00:00:00'),
    (75, 39, '2020-06-05 00:00:00', '2024-06-05 00:00:00');
  INSERT INTO active_storage_attachments(id, name, record_type, record_id, blob_id, created_at) VALUES
    (130, 'media', 'Media', 74, 100, '2020-10-04 00:00:00'),
    (131, 'media', 'Media', 75, 111, '2020-10-04 00:00:00');
  INSERT INTO speakers(id, name, created_at, updated_at, birthdate, birthplace_id, speaker_community, community_id)
  VALUES (44, 'Secreto speaker of the year nineteen', '2020-03-04 00:00:00', '2024-03-04 00:00:00',
    '0019-05-06 10:20:30', NULL, NULL, 10);
`;

/** `bad` stories of community 10 with a five-digit interview date, then `good` ones. */
const dated = (bad: number, good = 0): string => {
  const row = (n: number, date: string): string =>
    `(${1000 + n}, 'Secreto filler story', '2020-01-01 00:00:00', '2024-01-01 00:00:00', 2, ${date}, 10)`;
  const rows = [
    ...Array.from({ length: bad }, (_empty, n) =>
      row(n, "'12019-01-01 00:00:00'")
    ),
    ...Array.from({ length: good }, (_empty, n) => row(bad + n, 'NULL')),
  ];
  return (
    'INSERT INTO stories(id, title, created_at, updated_at, permission_level, date_interviewed, community_id) VALUES ' +
    rows.join(', ') +
    ';'
  );
};

/** What the plain fixture gives community 10 through the rules. */
const FIXTURE_CODES = {
  cross_community_reference: 1,
  email_collision: 2,
  identifier_cross_kind_collision: 2,
  url_missing: 1,
};

interface Report {
  communities: Array<{
    communityId: number;
    totals: Record<string, number>;
    rows: Array<Record<string, unknown>>;
  }>;
  operator: {
    totals: Record<string, number>;
    rows: Array<Record<string, unknown>>;
  };
  byCode: Record<string, number>;
}

describeWithPostgres('the rules through the pipeline', () => {
  let work: string;
  /** The plain fixture: three rows still stop the run. */
  let base: string;
  /** The fixture without those rows, plus the real case. */
  let repaired: string;
  /** The transform output of `repaired`, made without --allow-manual. */
  let output: string;
  /** The real case, captured with --community (a partial bundle). */
  let partial: string;
  /** 21 repaired rows in community 10. */
  let rowLimit: string;
  /** 6 of the 9 stories of community 10, and 6 of its 300. */
  let shareAbove: string;
  let shareAt: string;

  const read = async (dir: string, name: string): Promise<string> =>
    readFile(join(dir, name), 'utf8');

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'rails-rules-'));
    const capture = async (
      name: string,
      sql: string[] = [],
      communities?: string[]
    ) => {
      const bundleDir = join(work, name);
      await withIsolatedRailsDatabase(sourceUrl!, async (dbUrl, pool) => {
        await loadFixtureSql(pool, '2024');
        for (const statement of sql) await pool.query(statement);
        await captureRailsToBundle({
          sourceUrl: dbUrl,
          outputDir: bundleDir,
          blobRoot: join(fixtureDir, 'blobs'),
          ...(communities ? { communities } : {}),
        });
      });
      return bundleDir;
    };
    base = await capture('base');
    repaired = await capture('repaired', [...WITHOUT_STOPS, REAL_CASE]);
    partial = await capture(
      'partial',
      [
        ...WITHOUT_STOPS,
        REAL_CASE,
        // with speaker_stories 11: three links to a speaker or story of no row
        'INSERT INTO speaker_stories(id, speaker_id, story_id) VALUES (13, 9995, 39), (14, 41, 9994)',
      ],
      ['rio_verde']
    );
    rowLimit = await capture('row-limit', [dated(15)]);
    shareAbove = await capture('share-above', [dated(5)]);
    shareAt = await capture('share-at', [dated(5, 291)]);
    output = join(work, 'output');
    await transformRailsBundle({ bundleDir: repaired, outputDir: output });
  }, 240_000);

  /** What a transform does: its manifest, or the error it stopped with. */
  const attempt = (
    bundleDir: string,
    name: string,
    options: Partial<Parameters<typeof transformRailsBundle>[0]> = {}
  ) =>
    transformRailsBundle({
      bundleDir,
      outputDir: join(work, name),
      ...options,
    }).then(
      (manifest) => ({ manifest, error: undefined as unknown as Error }),
      (error: unknown) => ({
        manifest: undefined as unknown as TransformManifest,
        error: error as Error,
      })
    );

  const reportOf = async (dir: string): Promise<Report> =>
    JSON.parse(await read(dir, 'migration-report.json'));

  /**
   * A stopped run leaves only `<output>.stopped-<random id>/` with the report;
   * this is the path of that report.
   */
  const stoppedReport = async (name: string): Promise<string> => {
    const left = (await readdir(work)).filter(
      (entry) => entry === name || entry.startsWith(name + '.')
    );
    expect(left, name).toEqual([
      expect.stringMatching(
        new RegExp(
          '^' + name + '\\.stopped-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        )
      ),
    ]);
    expect(await readdir(join(work, left[0]!)), name).toEqual([
      'migration-report.json',
    ]);
    return join(work, left[0]!, 'migration-report.json');
  };

  /** What the fixture's MANUAL rows add to the message of a stop by limits. */
  const ALSO_MANUAL =
    '\nAlso 3 MANUAL item(s):\n' +
    '  communities#12 slug_missing\n' +
    '  flipper_features#97 unknown_enabled_flag\n' +
    '  users#201 role_super_admin_contradiction';

  it('passes without --allow-manual where the fixture still stops, and only the rules differ', async () => {
    const { error } = await attempt(base, 'stops');
    // ids and codes only: no name, no address
    expect(error).toBeInstanceOf(ManualReviewRequiredError);
    expect(error.message).toBe(
      'Transform found 3 MANUAL item(s); resolve them or pass --allow-manual to exclude them:\n' +
        '  communities#12 slug_missing\n' +
        '  flipper_features#97 unknown_enabled_flag\n' +
        '  users#201 role_super_admin_contradiction\n' +
        'Every row: ' +
        (await stoppedReport('stops'))
    );
    const manifest = JSON.parse(
      await read(output, 'manifest.json')
    ) as TransformManifest;
    expect(manifest.manual).toEqual([]);
    expect(manifest.options).toMatchObject({ allowManual: false });
    const report = await reportOf(output);
    expect(report.operator.rows).toEqual([]);
    expect(report.communities.map((part) => part.communityId)).toEqual([
      10, 11,
    ]);
    const ten = report.communities[0]!.rows.map((row) =>
      [row.table, row.id, row.code, row.action, row.field].map(String).join(' ')
    );
    expect(ten).toEqual([
      'media_links 81 url_missing left_out null',
      'places_stories 11 place_missing left_out null',
      'places_stories 12 story_missing left_out null',
      'speaker_stories 11 speaker_missing left_out null',
      'stories 33 cross_community_reference left_out interviewer_id',
      'stories 39 date_interviewed_invalid repaired date_interviewed',
      'users 20 email_collision repaired email',
      'users 22 identifier_cross_kind_collision repaired email',
      'users 28 email_collision repaired email',
      'users 29 identifier_cross_kind_collision repaired username',
    ]);
    expect(report.byCode).toEqual({
      ...FIXTURE_CODES,
      date_interviewed_invalid: 1,
      place_missing: 1,
      speaker_missing: 1,
      story_missing: 1,
      password_hash_malformed: 1,
    });
    expect(report.communities[0]!.totals).toEqual({
      rows: 10,
      counted: 10,
      repaired: 5,
      inactive: 0,
      leftOut: 5,
      archived: 0,
    });
    // Every source row has exactly one status, and they add up.
    for (const [table, source] of Object.entries(manifest.sourceCounts)) {
      const statuses = Object.values(manifest.dispositions[table] ?? {});
      expect(
        statuses.reduce((sum, count) => sum + count, 0),
        table
      ).toBe(source);
    }
  });

  it('passes the real case on a partial capture without --allow-manual', async () => {
    expect(JSON.parse(await read(partial, 'manifest.json'))).toMatchObject({
      complete: false,
    });
    const { manifest, error } = await attempt(partial, 'partial-output', {
      communities: ['rio_verde'],
    });
    expect(error).toBeUndefined();
    expect(manifest.manual).toEqual([]);
    const dir = join(work, 'partial-output');
    const db = new Database(join(dir, 'v2.sqlite'), { readonly: true });
    try {
      expect(
        db.prepare('SELECT date_interviewed FROM stories WHERE id = 39').get()
      ).toEqual({ date_interviewed: null });
    } finally {
      db.close();
    }
    const rows = (await reportOf(dir)).communities.flatMap((part) => part.rows);
    expect(rows).toEqual(
      expect.arrayContaining(
        [
          ['stories', '39', 'date_interviewed_invalid', 'repaired'],
          ['speaker_stories', '11', 'speaker_missing', 'left_out'],
          ['speaker_stories', '13', 'speaker_missing', 'left_out'],
          ['speaker_stories', '14', 'story_missing', 'left_out'],
        ].map(([table, id, code, action]) =>
          expect.objectContaining({ table, id, code, action })
        )
      )
    );
  });

  it('keeps the original of each repaired or left-out row in the restricted archive', async () => {
    const archive = new Database(join(output, 'legacy-archive.sqlite'), {
      readonly: true,
    });
    const fields = archive
      .prepare(
        "SELECT source_id, column_name, value FROM archived_fields WHERE table_name = 'stories' AND source_id = '39' AND column_name = 'date_interviewed'"
      )
      .all();
    const rows = archive
      .prepare(
        "SELECT table_name, source_id, reason FROM archived_rows WHERE (table_name = 'places_stories' AND source_id IN ('11', '12')) OR (table_name = 'speaker_stories' AND source_id = '11') ORDER BY table_name, source_id"
      )
      .all();
    archive.close();
    expect(fields).toEqual([
      {
        source_id: '39',
        column_name: 'date_interviewed',
        value: '12019-01-01 00:00:00',
      },
    ]);
    expect(rows).toEqual([
      {
        table_name: 'places_stories',
        source_id: '11',
        reason: 'place_missing',
      },
      {
        table_name: 'places_stories',
        source_id: '12',
        reason: 'story_missing',
      },
      {
        table_name: 'speaker_stories',
        source_id: '11',
        reason: 'speaker_missing',
      },
    ]);
  });

  it('two runs of the same bundle give the same files, report included', async () => {
    const again = join(work, 'again');
    await transformRailsBundle({ bundleDir: repaired, outputDir: again });
    const files = async (dir: string): Promise<string[]> =>
      (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
        .sort();
    const names = await files(output);
    expect(names).toEqual(
      expect.arrayContaining(['manifest.json', 'migration-report.json'])
    );
    expect(await files(again)).toEqual(names);
    for (const name of names) {
      expect(
        (await readFile(join(output, name))).equals(
          await readFile(join(again, name))
        ),
        name
      ).toBe(true);
    }
  }, 60_000);

  it('holds no value and no name in the report, the warnings or the errors', async () => {
    for (const name of [
      'migration-report.json',
      'manifest.json',
      'validation-summary.txt',
    ]) {
      const text = await read(output, name);
      for (const value of [
        'Secreto',
        '12019-01-01',
        '0019-05-06',
        'Interviewed',
        'Unclassified',
        'Община',
        'example.org',
        'cost15_user',
      ]) {
        expect(text, name + ' must not hold ' + value).not.toContain(value);
      }
    }
    const { error } = await attempt(rowLimit, 'no-value');
    expect(error).toBeInstanceOf(RepairsOverLimitError);
    expect(error.message).not.toMatch(/Secreto|12019|example\.org/);
    await expect(
      read(join(work, 'no-value'), 'migration-report.json')
    ).rejects.toThrow();
  });

  // The last column is true for PostgreSQL only: its application reads a
  // timestamp of a year below 100 wrongly today (see the test that returns
  // such a date).
  describe.each([
    ['Node + SQLite', sqliteTarget, false],
    ['Workers + D1', d1Target, false],
    ['Node + PostgreSQL', postgresTarget, true],
  ] as const)('loaded into %s', (name, open, postgres) => {
    let target: Target;
    const get = async (path: string) => {
      const response = await target.request(path);
      expect(response.status, path).toBe(200);
      return ((await response.json()) as { data: Record<string, any> }).data;
    };

    beforeAll(async () => {
      target = await open(output, join(work, 'serve-' + name.split(' ')[2]));
    }, 180_000);
    afterAll(async () => {
      await target?.close();
    });

    it('serves the real case: everything arrives, without the date and the three links', async () => {
      const story = await get('/v2/public/communities/rio_verde/stories/39');
      expect(story).toMatchObject({
        id: 39,
        visibility: 'public',
        dateInterviewed: null,
      });
      expect(story.places.map((place: { id: number }) => place.id)).toEqual([
        50,
      ]);
      expect(
        story.speakers.map((speaker: { id: number }) => speaker.id)
      ).toEqual([41]);
      expect(story.interviewLocation).toMatchObject({ id: 50 });
      expect(story.interviewer).toMatchObject({ id: 40 });
      expect(story.externalMediaLinks).toEqual([]);
      // two media, each with its attachment, and their bytes
      expect(
        story.attachments.map((file: Record<string, unknown>) => [
          file.id,
          file.role,
          file.ordinal,
          file.byteSize,
        ])
      ).toEqual([
        [130, 'story_media', 0, 73],
        [131, 'story_media', 1, 84],
      ]);
      for (const [attachment, key] of [
        [130, 'storymedia01'],
        [131, 'sharedblob01'],
      ] as const) {
        const url = story.attachments.find(
          (file: { id: number }) => file.id === attachment
        ).url as string;
        const media = await target.request(url.slice(ORIGIN.length));
        expect(media.status, key).toBe(200);
        expect(
          Buffer.from(await media.arrayBuffer()).equals(
            await readFile(
              join(fixtureDir, 'blobs', key.slice(0, 2), key.slice(2, 4), key)
            )
          )
        ).toBe(true);
      }
      // straight from the loaded database
      expect(
        await target.query(
          'SELECT place_id FROM story_places WHERE story_id = 39'
        )
      ).toEqual([{ place_id: 50 }]);
      expect(
        await target.query(
          'SELECT speaker_id FROM story_speakers WHERE story_id = 39'
        )
      ).toEqual([{ speaker_id: 41 }]);
      expect(
        await target.query(
          "SELECT id, role, ordinal FROM attachments WHERE owner_type = 'story' AND owner_id = 39 ORDER BY ordinal"
        )
      ).toEqual([
        { id: 130, role: 'story_media', ordinal: 0 },
        { id: 131, role: 'story_media', ordinal: 1 },
      ]);
      expect(
        await target.query('SELECT date_interviewed FROM stories WHERE id = 39')
      ).toEqual([{ date_interviewed: null }]);
    });

    it('keeps a date and a timestamp of a year below 100', async () => {
      expect(
        await target.query(
          'SELECT id, date_interviewed, created_at FROM stories WHERE id IN (37, 38) ORDER BY id'
        )
      ).toEqual(
        postgres
          ? [
              {
                id: 37,
                date_interviewed: null,
                created_at: '0044-03-15 01:02:03',
              },
              {
                id: 38,
                date_interviewed: '0019-05-06 10:20:30',
                created_at: '2020-05-08 00:00:00',
              },
            ]
          : [
              {
                id: 37,
                date_interviewed: null,
                created_at: Date.parse('0044-03-15T01:02:03Z'),
              },
              {
                id: 38,
                date_interviewed: Date.parse('0019-05-06T10:20:30Z'),
                created_at: Date.parse('2020-05-08T00:00:00Z'),
              },
            ]
      );
      // a birth date is a calendar date: text on both sides
      expect(
        await get('/v2/public/communities/rio_verde/speakers/44')
      ).toMatchObject({ id: 44, birthDate: '0019-05-06' });
    });

    it('returns such a date as ISO 8601 with four digits', async () => {
      const thirtySeven = await get(
        '/v2/public/communities/rio_verde/stories/37'
      );
      const thirtyEight = await target.request(
        '/v2/public/communities/rio_verde/stories/38'
      );
      const list = await target.request(
        '/v2/public/communities/rio_verde/stories'
      );
      if (postgres) {
        // Present behaviour, kept here until it is decided (#490): the
        // application on PostgreSQL reads a timestamp of a year below 100
        // with the legacy date parser of JavaScript. It turns 0044 into 2044,
        // and cannot read 0019 at all, so every answer that holds that story
        // fails with 503, the list of the community included. The database
        // keeps both dates, as the test above shows; SQLite and D1 return
        // both as they went in.
        expect(thirtySeven.createdAt).toBe('2044-03-15T01:02:03.000Z');
        expect(thirtyEight.status).toBe(503);
        expect(list.status).toBe(503);
        return;
      }
      expect(thirtySeven.createdAt).toBe('0044-03-15T01:02:03.000Z');
      expect(thirtyEight.status).toBe(200);
      expect(
        ((await thirtyEight.json()) as { data: Record<string, unknown> }).data
      ).toMatchObject({
        id: 38,
        dateInterviewed: '0019-05-06T10:20:30.000Z',
      });
      expect(list.status).toBe(200);
      expect(
        (
          (await list.json()) as { data: { stories: Array<{ id: number }> } }
        ).data.stories.map((story) => story.id)
      ).toEqual(expect.arrayContaining([37, 38, 39]));
    });
  });

  describe('the limits', () => {
    const codes = (bad: number) => ({
      ...FIXTURE_CODES,
      date_interviewed_invalid: bad,
    });
    const head =
      'Transform stopped: 1 community has more rows repaired or left out by the rules than the limits allow. ' +
      'Correct the source in V1 and capture again. For a count the owner approved, ' +
      'pass --accept-repairs COMMUNITY_ID=COUNT with exactly that count:\n';

    it('stop the run on more than 20 rows of one community, also with --allow-manual, and leave nothing', async () => {
      for (const [name, options] of [
        ['rows-plain', {}],
        ['rows-manual', { allowManual: true }],
      ] as const) {
        const { manifest, error } = await attempt(rowLimit, name, options);
        expect(manifest, name).toBeUndefined();
        expect(error, name).toBeInstanceOf(RepairsOverLimitError);
        expect((error as RepairsOverLimitError).communities).toEqual([
          { communityId: 10, count: 21, codes: codes(15) },
        ]);
        expect(error.message, name).toBe(
          head +
            '  community 10: 21 repaired or left-out rows, more than 20 [cross_community_reference 1, date_interviewed_invalid 15, email_collision 2, identifier_cross_kind_collision 2, url_missing 1]' +
            ALSO_MANUAL +
            '\nEvery row: ' +
            (await stoppedReport(name))
        );
        await expect(stat(join(work, name))).rejects.toThrow();
      }
    }, 120_000);

    it('stop the run on more than 2 % of a table, from five such rows', async () => {
      const { manifest, error } = await attempt(shareAbove, 'share-plain');
      expect(manifest).toBeUndefined();
      expect(error).toBeInstanceOf(RepairsOverLimitError);
      expect((error as RepairsOverLimitError).communities).toEqual([
        {
          communityId: 10,
          count: 11,
          codes: codes(5),
          table: { name: 'stories', counted: 6, source: 9 },
        },
      ]);
      expect(error.message).toBe(
        head +
          '  community 10: 11 repaired or left-out rows (6 of 9 in stories, more than 2 %) [cross_community_reference 1, date_interviewed_invalid 5, email_collision 2, identifier_cross_kind_collision 2, url_missing 1]' +
          ALSO_MANUAL +
          '\nEvery row: ' +
          (await stoppedReport('share-plain'))
      );
      await expect(stat(join(work, 'share-plain'))).rejects.toThrow();
    });

    it('do not stop at 2 %, nor under 20 rows', async () => {
      // Only the MANUAL rows of the fixture stop this one.
      const plain = await attempt(shareAt, 'at-plain');
      expect(plain.error).toBeInstanceOf(ManualReviewRequiredError);
      const { manifest, error } = await attempt(shareAt, 'at-manual', {
        allowManual: true,
      });
      expect(error).toBeUndefined();
      expect(manifest.repairs.communities).toEqual([
        { communityId: 10, rows: 11, counted: 11 },
        // the malformed hash of the fixture
        { communityId: 11, rows: 1, counted: 1 },
      ]);
    }, 120_000);

    it('let exactly the approved count through, for that community only', async () => {
      const exact = await attempt(rowLimit, 'exact', {
        allowManual: true,
        acceptRepairs: { '10': 21 },
      });
      expect(exact.error).toBeUndefined();
      expect(exact.manifest.options.acceptRepairs).toEqual({ '10': 21 });
      expect(
        (await reportOf(join(work, 'exact'))).communities[0]!.totals
      ).toMatchObject({ rows: 21, counted: 21 });

      for (const approved of [20, 22]) {
        const other = await attempt(rowLimit, 'other-' + approved, {
          allowManual: true,
          acceptRepairs: { '10': approved },
        });
        expect(other.manifest).toBeUndefined();
        expect((other.error as RepairsOverLimitError).communities).toEqual([
          { communityId: 10, count: 21, codes: codes(15), approved },
        ]);
        expect(other.error.message).toBe(
          head +
            `  community 10: 21 repaired or left-out rows, but ${approved} approved [cross_community_reference 1, date_interviewed_invalid 15, email_collision 2, identifier_cross_kind_collision 2, url_missing 1]` +
            ALSO_MANUAL +
            '\nEvery row: ' +
            (await stoppedReport('other-' + approved))
        );
        await expect(stat(join(work, 'other-' + approved))).rejects.toThrow();
      }

      // An approval for another community (its own exact count) does not cover this one.
      const elsewhere = await attempt(rowLimit, 'elsewhere', {
        allowManual: true,
        acceptRepairs: { '11': 1 },
      });
      expect((elsewhere.error as RepairsOverLimitError).communities).toEqual([
        { communityId: 10, count: 21, codes: codes(15) },
      ]);
      // An id the source does not have is a mistake on the command line.
      const unknown = await attempt(rowLimit, 'unknown', {
        allowManual: true,
        acceptRepairs: { '99': 1 },
      });
      expect(unknown.error.message).toBe(
        '--accept-repairs names community 99, which the source does not have'
      );
    }, 240_000);
  });
});
