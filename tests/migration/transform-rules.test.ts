/**
 * Rows that a rule changes or leaves out in the Rails transform (#490): one
 * test per code, the account rules, the limits and the report. Pure planning
 * with in-memory bundles; the whole pipeline is in
 * transform-rules.integration.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { SourceRow } from '../../src/migration/v2/bundle-reader.js';
import { parseTimestamp, planTransform } from '../../src/migration/v2/plan.js';
import {
  REPAIR_ROW_LIMIT,
  REPAIR_SHARE_MINIMUM,
  buildMigrationReport,
  repairCounts,
  type Repair,
  type RepairAction,
} from '../../src/migration/v2/report.js';
import {
  RepairsOverLimitError,
  parseAcceptRepairs,
  repairLimitLine,
  repairSummaryLines,
} from '../../src/migration/v2/transform.js';

import {
  STAMP,
  YEAR_19,
  BCRYPT,
  attachment,
  bundleOf,
  community,
  deep,
  lines,
  member,
  msOf19,
  place,
  run,
  scene,
  speaker,
  statuses,
  story,
  theme,
  user,
  type Plan,
  type Tables,
} from './rules-scene.js';
import { sha256Hex } from '../../src/shared/auth-crypto.js';

describe('parseTimestamp: years below 100', () => {
  it.each(['0001-01-01 00:00:00', YEAR_19, '0099-12-31 23:59:59'])(
    'keeps %s as written, where Date.UTC read the year as 1900',
    (value) => {
      const parsed = parseTimestamp(value);
      expect(new Date(parsed!.ms).toISOString()).toBe(
        value.replace(' ', 'T') + '.000Z'
      );
      expect(parsed!.subMillisecond).toBe(false);
    }
  );

  it('keeps the fraction flag for these years too', () => {
    expect(parseTimestamp(YEAR_19 + '.123456')).toEqual({
      ms: msOf19 + 123,
      subMillisecond: true,
    });
  });

  it('does not move any other year', () => {
    expect(parseTimestamp('2019-05-06 10:20:30')?.ms).toBe(
      Date.UTC(2019, 4, 6, 10, 20, 30)
    );
    expect(parseTimestamp('0100-05-06 10:20:30')?.ms).toBe(
      Date.UTC(100, 4, 6, 10, 20, 30)
    );
    expect(parseTimestamp('1969-12-31 23:59:59.9')?.ms).toBe(-100);
  });

  it.each([
    '0000-01-01 00:00:00',
    '0043-02-29 00:00:00',
    '0019-02-30 00:00:00',
    '2019-02-30 00:00:00',
    '0019-13-01 00:00:00',
    '0019-01-01 24:00:00',
    '0019-05-06',
    'yesterday',
  ])('still refuses %s', (value) => {
    expect(parseTimestamp(value)).toBe(null);
  });

  it('lets a required timestamp of such a year through', () => {
    const plan = planTransform(
      bundleOf({
        communities: [
          community('1', {
            slug: 'one',
            created_at: '0044-03-15 01:02:03',
            updated_at: '2024-01-02 03:04:05',
          }),
        ],
      })
    );
    expect(plan.canonical.communities[0]?.created_at).toBe(
      Date.parse('0044-03-15T01:02:03Z')
    );
    expect(plan.manual).toEqual([]);
    expect(plan.repairs).toEqual([]);
  });
});

describe('repaired automatically', () => {
  it.each([
    ['a year of five digits', '12019-01-01 00:00:00'],
    ['an impossible day', '2019-02-30 00:00:00'],
    ['text', 'spring'],
  ])(
    'date_interviewed_invalid: leaves the date of %s empty',
    (_label, date) => {
      const plan = run({
        stories: [story('50', '1', { date_interviewed: date })],
      });
      expect(plan.canonical.stories).toMatchObject([
        { id: 50, date_interviewed: null },
      ]);
      expect(lines(plan)).toEqual([
        '1 | stories | 50 | date_interviewed_invalid | repaired | date_interviewed | true',
      ]);
      expect(plan.warnings).toContainEqual({
        code: 'date_interviewed_invalid',
        table: 'stories',
        id: '50',
      });
      expect(plan.archivedFields).toContainEqual({
        table: 'stories',
        id: '50',
        column: 'date_interviewed',
        disposition: 'ARCHIVE',
        value: date,
      });
      expect(plan.manual).toEqual([]);
      expect(plan.statusCounts.stories?.imported).toBe(1);
    }
  );

  it('keeps a date of the year 0019, which V2 can store as it is', () => {
    const plan = run({
      stories: [story('50', '1', { date_interviewed: YEAR_19 })],
    });
    expect(plan.canonical.stories[0]?.date_interviewed).toBe(msOf19);
    expect(plan.repairs).toEqual([]);
  });

  it('birthdate_invalid: leaves the birth date empty and keeps the speaker', () => {
    const plan = run({
      speakers: [speaker('40', '1', { birthdate: 'not a date' })],
    });
    expect(plan.canonical.speakers).toMatchObject([
      { id: 40, birth_date: null },
    ]);
    expect(lines(plan)).toEqual([
      '1 | speakers | 40 | birthdate_invalid | repaired | birthdate | true',
    ]);
    expect(plan.archivedFields).toContainEqual({
      table: 'speakers',
      id: '40',
      column: 'birthdate',
      disposition: 'ARCHIVE',
      value: 'not a date',
    });
    expect(plan.manual).toEqual([]);
  });

  it('keeps a birth date of the year 0019', () => {
    const plan = run({
      speakers: [speaker('40', '1', { birthdate: YEAR_19 })],
    });
    expect(plan.canonical.speakers[0]?.birth_date).toBe('0019-05-06');
    expect(plan.repairs).toEqual([]);
  });

  it.each([
    ['coordinate_invalid', { lat: 'north', long: '-48.49' }],
    ['coordinate_out_of_range', { lat: '999', long: '-48.49' }],
    ['coordinate_out_of_range', { lat: '-1.45', long: '-180.000001' }],
  ] as const)('%s: leaves both coordinates empty', (code, extra) => {
    const plan = run({ places: [place('30', '1', extra)] });
    expect(plan.canonical.places).toMatchObject([
      { id: 30, latitude: null, longitude: null },
    ]);
    expect(lines(plan)).toEqual([
      '1 | places | 30 | ' + code + ' | repaired | lat,long | true',
    ]);
    for (const column of ['lat', 'long'] as const) {
      expect(plan.archivedFields).toContainEqual({
        table: 'places',
        id: '30',
        column,
        disposition: 'ARCHIVE',
        value: extra[column],
      });
    }
    expect(plan.manual).toEqual([]);
  });

  it('decimal_invalid: leaves only the setting that is not a number empty', () => {
    const plan = run({
      themes: [theme('60', '1', { zoom: 'ten', center_lat: '-1.5' })],
    });
    expect(plan.canonical.community_map_configs[0]).toMatchObject({
      community_id: 1,
      zoom: null,
      center_latitude: -1.5,
    });
    expect(lines(plan)).toEqual([
      '1 | themes | 60 | decimal_invalid | repaired | zoom | true',
    ]);
    expect(plan.archivedFields).toContainEqual({
      table: 'themes',
      id: '60',
      column: 'zoom',
      disposition: 'ARCHIVE',
      value: 'ten',
    });
    expect(plan.manual).toEqual([]);
  });

  it('bounds_inverted: leaves the four bounds empty', () => {
    const plan = run({
      themes: [
        theme('60', '1', {
          sw_boundary_lat: '-1',
          sw_boundary_long: '-49',
          ne_boundary_lat: '-2',
          ne_boundary_long: '-48',
          zoom: '8',
        }),
      ],
    });
    expect(plan.canonical.community_map_configs[0]).toMatchObject({
      south_west_latitude: null,
      south_west_longitude: null,
      north_east_latitude: null,
      north_east_longitude: null,
      zoom: 8,
    });
    expect(lines(plan)).toEqual([
      '1 | themes | 60 | bounds_inverted | repaired | sw_boundary_lat,sw_boundary_long,ne_boundary_lat,ne_boundary_long | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('projection_unknown: leaves the projection empty', () => {
    const plan = run({
      themes: [theme('60', '1', { map_projection: '99', zoom: '8' })],
    });
    expect(plan.canonical.community_map_configs[0]).toMatchObject({
      projection: null,
      zoom: 8,
    });
    expect(lines(plan)).toEqual([
      '1 | themes | 60 | projection_unknown | repaired | map_projection | true',
    ]);
    expect(plan.archivedFields).toContainEqual({
      table: 'themes',
      id: '60',
      column: 'map_projection',
      disposition: 'ARCHIVE',
      value: '99',
    });
  });

  it.each([
    ['null', null, null],
    ['text', 'maybe', 'maybe'],
  ] as const)(
    'public_invalid: a flag that is %s makes the community private',
    (_label, flag, archived) => {
      const plan = run({
        communities: [community('1', { slug: 'one', public: flag })],
      });
      expect(plan.canonical.communities[0]?.public_stories).toBe(0);
      expect(lines(plan)).toEqual([
        '1 | communities | 1 | public_invalid | repaired | public | true',
      ]);
      // A NULL flag has nothing to keep; anything else stays in the archive.
      expect(
        plan.archivedFields.filter(
          (field) => field.table === 'communities' && field.column === 'public'
        )
      ).toEqual(
        archived === null
          ? []
          : [
              {
                table: 'communities',
                id: '1',
                column: 'public',
                disposition: 'ARCHIVE',
                value: archived,
              },
            ]
      );
      expect(plan.manual).toEqual([]);
    }
  );

  it.each([
    ['communities', 'description', '1'],
    ['places', 'description', '30'],
    ['stories', 'desc', '50'],
  ] as const)(
    'description_unprocessable: keeps the text of %s without any markup',
    (table, column, id) => {
      const raw = deep('Kept <b>text</b>');
      const plan = run({
        [table]: [
          table === 'stories'
            ? story(id, '1', { [column]: raw })
            : table === 'places'
              ? place(id, '1', { [column]: raw })
              : community(id, { slug: 'one', [column]: raw }),
        ],
      });
      const imported = plan.canonical[table][0];
      expect(imported?.description).toBe('Kept text');
      expect(imported?.description_plain).toBe('Kept text');
      expect(lines(plan)).toEqual([
        '1 | ' +
          table +
          ' | ' +
          id +
          ' | description_unprocessable | repaired | ' +
          column +
          ' | true',
      ]);
      expect(plan.archivedFields).toContainEqual({
        table,
        id,
        column,
        disposition: 'ARCHIVE',
        value: raw,
      });
      expect(plan.manual).toEqual([]);
    }
  );

  it.each([
    ['description_unprocessable', 'x'.repeat(80_001)],
    ['description_exceeds_max_length', deep('x'.repeat(20_001))],
  ] as const)('still stops with %s when that fails', (code, raw) => {
    const plan = run({ stories: [story('50', '1', { desc: raw })] });
    expect(plan.canonical.stories).toEqual([]);
    expect(plan.manual).toEqual([{ table: 'stories', id: '50', code }]);
    expect(plan.repairs).toEqual([]);
  });
});

describe('left out or archived, and reported', () => {
  const linked = (extra: Tables): Tables => ({
    places: [place('30', '1')],
    speakers: [speaker('40', '1')],
    stories: [story('50', '1'), story('51', '2')],
    ...extra,
  });
  const edge = (id: string, storyId: string, otherId: string): SourceRow => ({
    id,
    story_id: storyId,
    place_id: otherId,
    speaker_id: otherId,
  });

  it.each([
    ['orphan_edge', 'places_stories', edge('9', '9000', '9001'), null],
    ['story_missing', 'places_stories', edge('9', '9000', '30'), 1],
    ['place_missing', 'places_stories', edge('9', '50', '9001'), 1],
    ['speaker_missing', 'speaker_stories', edge('9', '50', '9001'), 1],
  ] as const)('%s: leaves the link out', (code, table, row, communityId) => {
    const plan = run(linked({ [table]: [row] }));
    expect(
      plan.canonical[
        table === 'places_stories' ? 'story_places' : 'story_speakers'
      ]
    ).toEqual([]);
    expect(statuses(plan, table)).toEqual({ archived: 1 });
    expect(plan.archivedRows).toContainEqual({
      table,
      id: '9',
      reason: code,
      row,
    });
    expect(lines(plan)).toEqual([
      communityId +
        ' | ' +
        table +
        ' | 9 | ' +
        code +
        ' | left_out | null | true',
    ]);
    expect(plan.warnings).toContainEqual({ code, table, id: '9' });
    expect(plan.manual).toEqual([]);
    expect(plan.canonical.stories).toHaveLength(2);
  });

  it('dangling_reference: a reference to a row that is surely absent', () => {
    const plan = run(
      linked({
        stories: [
          {
            ...story('50', '1'),
            interviewer_id: '777',
            interview_location_id: '888',
          },
        ],
        speakers: [{ ...speaker('40', '1'), birthplace_id: '888' }],
      })
    );
    expect(plan.canonical.stories[0]).toMatchObject({
      id: 50,
      interviewer_id: null,
      interview_location_id: null,
    });
    expect(plan.canonical.speakers[0]).toMatchObject({
      id: 40,
      birthplace_id: null,
    });
    expect(lines(plan)).toEqual([
      '1 | speakers | 40 | dangling_reference | left_out | birthplace_id | true',
      '1 | stories | 50 | dangling_reference | left_out | interview_location_id | true',
      '1 | stories | 50 | dangling_reference | left_out | interviewer_id | true',
    ]);
    expect(plan.warnings).toContainEqual({
      code: 'optional_reference_missing:interviewer_id',
      table: 'stories',
      id: '50',
    });
    expect(plan.manual).toEqual([]);
  });

  it('cross_community_reference: the reference goes, the record and its audience stay', () => {
    const plan = run(
      linked({
        places: [place('30', '1'), place('31', '2')],
        speakers: [speaker('40', '1'), speaker('41', '2')],
        stories: [
          {
            ...story('50', '1', { permission_level: '0' }),
            interviewer_id: '41',
            interview_location_id: '31',
          },
        ],
        places_stories: [edge('9', '50', '31')],
        speaker_stories: [edge('8', '50', '41')],
      })
    );
    expect(plan.canonical.stories[0]).toMatchObject({
      id: 50,
      interviewer_id: null,
      interview_location_id: null,
      privacy_level: 'public',
    });
    expect(lines(plan)).toEqual([
      '1 | places_stories | 9 | cross_community_reference | left_out | place_id | true',
      '1 | speaker_stories | 8 | cross_community_reference | left_out | speaker_id | true',
      '1 | stories | 50 | cross_community_reference | left_out | interview_location_id | true',
      '1 | stories | 50 | cross_community_reference | left_out | interviewer_id | true',
    ]);
    expect(plan.archivedFields).toContainEqual({
      table: 'stories',
      id: '50',
      column: 'interviewer_id',
      disposition: 'ARCHIVE',
      value: '41',
    });
    expect(statuses(plan, 'places_stories')).toEqual({ archived: 1 });
    expect(plan.manual).toEqual([]);
  });

  it('cross_community_reference: a birthplace in another community', () => {
    const plan = run({
      places: [place('31', '2')],
      speakers: [{ ...speaker('40', '1'), birthplace_id: '31' }],
    });
    expect(plan.canonical.speakers[0]).toMatchObject({
      id: 40,
      birthplace_id: null,
    });
    expect(lines(plan)).toEqual([
      '1 | speakers | 40 | cross_community_reference | left_out | birthplace_id | true',
    ]);
  });

  const link = (id: string, url: string | null): SourceRow => ({
    id,
    story_id: '50',
    url,
    created_at: STAMP,
    updated_at: STAMP,
  });
  it.each([
    ['url_missing', null],
    ['url_invalid', 'javascript:alert(1)'],
    ['url_invalid', 'not a url'],
    ['url_invalid', 'ftp://example.test/file'],
  ] as const)('%s (%s): leaves the link out', (code, url) => {
    const plan = run({
      stories: [story('50', '1')],
      media_links: [link('7', 'https://example.test/kept'), link('8', url)],
    });
    expect(plan.canonical.external_media_links.map((l) => l.id)).toEqual([7]);
    expect(statuses(plan, 'media_links')).toEqual({ imported: 1, archived: 1 });
    expect(plan.archivedRows).toContainEqual({
      table: 'media_links',
      id: '8',
      reason: code,
      row: link('8', url),
    });
    expect(lines(plan)).toEqual([
      '1 | media_links | 8 | ' + code + ' | left_out | null | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('media_story_missing: archives the media row', () => {
    const plan = run({
      stories: [story('50', '1')],
      media: [
        { id: '70', story_id: '50' },
        { id: '71', story_id: '9999' },
        { id: '72', story_id: null },
      ],
    });
    expect(statuses(plan, 'media')).toEqual({
      pending_media_slice: 1,
      archived: 2,
    });
    expect(lines(plan)).toEqual([
      'null | media | 71 | media_story_missing | archived | null | true',
      'null | media | 72 | media_story_missing | archived | null | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('attachment_unattributable: archives the attachment', () => {
    const plan = planTransform(
      scene(
        {
          active_storage_attachments: [
            attachment('1', 'Place', '9999', '100', 'file'),
          ],
        },
        ['100']
      )
    );
    expect(statuses(plan, 'active_storage_attachments')).toEqual({
      archived: 1,
    });
    expect(lines(plan)).toEqual([
      'null | active_storage_attachments | 1 | attachment_unattributable | archived | null | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('attachment_role_unknown: archives the attachment of the community', () => {
    const plan = planTransform(
      scene(
        {
          active_storage_attachments: [
            attachment('1', 'Community', '1', '100', 'logo'),
          ],
        },
        ['100']
      )
    );
    expect(plan.pendingMedia.attachments).toEqual([]);
    expect(statuses(plan, 'active_storage_attachments')).toEqual({
      archived: 1,
    });
    expect(lines(plan)).toEqual([
      '1 | active_storage_attachments | 1 | attachment_role_unknown | archived | null | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('attachment_role_unknown: its preview and variant only follow it', () => {
    const plan = planTransform(
      scene(
        {
          active_storage_attachments: [
            attachment('1', 'Community', '1', '100', 'logo'),
            attachment(
              '2',
              'ActiveStorage::VariantRecord',
              '5',
              '101',
              'image'
            ),
          ],
          active_storage_variant_records: [
            { id: '5', blob_id: '100', variation_digest: 'd' },
          ],
        },
        ['100', '101']
      )
    );
    expect(lines(plan)).toEqual([
      '1 | active_storage_attachments | 1 | attachment_role_unknown | archived | null | true',
      '1 | active_storage_attachments | 2 | media_owner_not_imported | archived | null | false',
      '1 | active_storage_variant_records | 5 | media_owner_not_imported | archived | null | false',
    ]);
    expect(statuses(plan, 'active_storage_attachments')).toEqual({
      archived: 1,
      excluded_dependency: 1,
    });
    expect(statuses(plan, 'active_storage_variant_records')).toEqual({
      excluded_dependency: 1,
    });
    expect(plan.pendingMedia.attachments).toEqual([]);
    expect(plan.manual).toEqual([]);
  });

  it('variant_unattributable: archives the variant record', () => {
    const plan = planTransform(
      scene(
        {
          active_storage_variant_records: [
            { id: '5', blob_id: '100', variation_digest: 'd' },
          ],
        },
        ['100']
      )
    );
    expect(statuses(plan, 'active_storage_variant_records')).toEqual({
      archived: 1,
    });
    expect(lines(plan)).toEqual([
      'null | active_storage_variant_records | 5 | variant_unattributable | archived | null | true',
    ]);
  });

  it('the file of an attachment a rule archived is archived with its bytes', () => {
    const plan = planTransform(
      scene(
        {
          active_storage_attachments: [
            attachment('1', 'Community', '1', '100', 'logo'),
          ],
        },
        ['100']
      )
    );
    expect(plan.pendingMedia.blobs.map((b) => [b.id, b.status])).toEqual([
      ['100', 'pending_media_slice'],
    ]);
    expect(plan.pendingMedia.archivedAttachments).toEqual([
      { id: '1', blobId: '100' },
    ]);
  });

  describe('what is not an orphan', () => {
    it('a malformed id still stops the run', () => {
      const plan = run(
        linked({
          places_stories: [edge('9', '50', '0'), edge('8', '-7', '30')],
        })
      );
      expect(plan.manual).toEqual([
        { table: 'places_stories', id: '8', code: 'story_missing' },
        { table: 'places_stories', id: '9', code: 'place_missing' },
      ]);
      expect(lines(plan, { table: 'places_stories' })).toEqual([]);
    });

    it('the id of a rejected row still stops the run', () => {
      const plan = run(
        linked({
          places: [place('0', '1')],
          places_stories: [edge('9', '50', '0')],
        })
      );
      expect(plan.manual).toEqual([
        { table: 'places', id: '0', code: 'invalid_id' },
        { table: 'places_stories', id: '9', code: 'place_missing' },
      ]);
    });

    it('a reference to a row that was itself rejected still stops', () => {
      const plan = run(
        linked({
          places: [place('30', '1', { created_at: 'yesterday' })],
          stories: [{ ...story('50', '1'), interview_location_id: '30' }],
        })
      );
      expect(plan.manual).toEqual(
        expect.arrayContaining([
          { table: 'places', id: '30', code: 'timestamp_invalid' },
          { table: 'stories', id: '50', code: 'reference_excluded' },
        ])
      );
      expect(lines(plan)).toEqual([]);
    });

    it('a link of a story that was not left out by a rule still stops', () => {
      const plan = run(
        linked({
          stories: [
            story('50', '1', { created_at: 'yesterday' }),
            story('51', '2'),
          ],
          places_stories: [edge('9', '50', '30')],
        })
      );
      expect(plan.manual).toEqual(
        expect.arrayContaining([
          { table: 'stories', id: '50', code: 'timestamp_invalid' },
          { table: 'places_stories', id: '9', code: 'story_excluded' },
        ])
      );
    });
  });

  it('a scoped run leaves out the orphans of a selected community only', () => {
    const plan = run(
      linked({
        places_stories: [edge('9', '50', '9001'), edge('8', '51', '9001')],
      }),
      {
        communities: ['one'],
      }
    );
    expect(lines(plan)).toEqual([
      '1 | places_stories | 9 | place_missing | left_out | null | true',
    ]);
    expect(statuses(plan, 'places_stories')).toEqual({
      archived: 1,
      not_selected: 1,
    });
    expect(plan.manual).toEqual([]);
  });

  it('a scoped run does not report a row that only follows an orphan of no community', () => {
    const plan = planTransform(
      scene(
        {
          media: [{ id: '71', story_id: '9999' }],
          active_storage_attachments: [attachment('1', 'Media', '71', '100')],
        },
        ['100']
      ),
      { communities: ['one'] }
    );
    expect(statuses(plan, 'media')).toEqual({ not_selected: 1 });
    expect(statuses(plan, 'active_storage_attachments')).toEqual({
      not_selected: 1,
    });
    expect(plan.repairs).toEqual([]);
    expect(plan.manual).toEqual([]);
  });

  /** What a --community capture of community 1 looks like: every row, fewer bytes. */
  const asPartial = (
    bundle: ReturnType<typeof scene>,
    capturedBlobs: string[] = []
  ): ReturnType<typeof scene> => {
    const manifest = bundle.manifest as unknown as {
      complete: boolean;
      blobSelection: { mode: string; communities: unknown[] };
      blobs: Array<{ id: string; sha256: string | null; disposition: string }>;
    };
    manifest.complete = false;
    manifest.blobSelection.mode = 'community_allowlist';
    manifest.blobSelection.communities = [{ id: 1, slug: 'one' }];
    for (const blob of manifest.blobs) {
      if (capturedBlobs.includes(blob.id)) continue;
      blob.disposition = 'not_selected';
      blob.sha256 = null;
    }
    return bundle;
  };

  it('a partial capture has every row: a complete and a partial bundle give the same result', () => {
    const tables = linked({
      stories: [
        { ...story('50', '1'), interviewer_id: '9001' },
        story('51', '2'),
      ],
      places_stories: [edge('9', '9000', '30'), edge('8', '50', '9001')],
      speaker_stories: [
        edge('7', '50', '9001'),
        edge('6', '9000', '40'),
        edge('5', '9000', '9001'),
      ],
      media: [
        { id: '71', story_id: '50' },
        { id: '72', story_id: '9999' },
        { id: '73', story_id: '51' },
      ],
      active_storage_attachments: [
        attachment('1', 'Media', '71', '100', 'media'),
        attachment('2', 'Media', '72', '101', 'media'),
        attachment('3', 'Media', '73', '102', 'media'),
        attachment('4', 'Place', '9001', '103'),
        attachment('5', 'Community', '1', '104', 'unknown'),
      ],
    });
    const blobs = ['100', '101', '102', '103', '104'];
    const result = (bundle: ReturnType<typeof scene>) => {
      const plan = planTransform(bundle, { communities: ['one'] });
      return {
        repairs: plan.repairs,
        counts: plan.statusCounts,
        imported: plan.canonical,
        manual: plan.manual,
        warnings: plan.warnings,
        archivedRows: plan.archivedRows,
        archivedFields: plan.archivedFields,
        attachments: plan.pendingMedia.attachments,
        archivedAttachments: plan.pendingMedia.archivedAttachments,
        blobs: plan.pendingMedia.blobs.map((b) => [b.id, b.status]),
      };
    };
    const complete = result(scene(tables, blobs));
    expect(
      complete.repairs.map((r) => r.table + '#' + r.id + ' ' + r.code)
    ).toEqual([
      'active_storage_attachments#5 attachment_role_unknown',
      'places_stories#8 place_missing',
      'places_stories#9 story_missing',
      'speaker_stories#6 story_missing',
      'speaker_stories#7 speaker_missing',
      'stories#50 dangling_reference',
    ]);
    expect(complete.manual).toEqual([]);
    // Blobs of community 1 only, as Stage 1 captures them.
    expect(result(asPartial(scene(tables, blobs), ['100', '104']))).toEqual(
      complete
    );
  });

  it('a partial capture lacks bytes only: a file that is needed and not in it stops the run', () => {
    const plan = planTransform(
      asPartial(
        scene(
          {
            active_storage_attachments: [
              attachment('1', 'Community', '1', '100', 'unknown'),
              attachment('2', 'Community', '1', '101', 'static_map'),
              attachment('3', 'Community', '2', '102', 'unknown'),
            ],
          },
          ['100', '101', '102']
        )
      ),
      { communities: ['one'] }
    );
    expect(plan.manual).toEqual([
      {
        table: 'active_storage_attachments',
        id: '1',
        code: 'media_bytes_not_captured',
      },
      {
        table: 'active_storage_attachments',
        id: '2',
        code: 'media_bytes_not_captured',
      },
    ]);
    expect(statuses(plan, 'active_storage_attachments')).toEqual({
      manual: 2,
      not_selected: 1,
    });
    expect(lines(plan)).toEqual([]);
  });

  it('null_community_user: archives the account', () => {
    const plan = run({
      users: [user('20', null, { role: '1', super_admin: 'false' })],
    });
    expect(plan.canonical.users.map((u) => u.id)).toEqual([10, 11]);
    expect(statuses(plan, 'users')).toEqual({ imported: 2, archived: 1 });
    expect(lines(plan)).toEqual([
      'null | users | 20 | null_community_user | archived | null | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('role_requires_community: archives the account with --include-system-users', () => {
    const plan = planTransform(
      scene({ users: [user('20', null, { role: '1', super_admin: 'false' })] }),
      { includeSystemUsers: true }
    );
    expect(plan.canonical.users.map((u) => u.id)).toEqual([10, 11]);
    expect(lines(plan)).toEqual([
      'null | users | 20 | role_requires_community | archived | null | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('imports the person the owner assigned, as before', () => {
    const plan = planTransform(
      scene({ users: [user('20', null, { role: '1', super_admin: 'false' })] }),
      { userAssignments: [{ userId: '20', communityId: '1' }] }
    );
    expect(plan.canonical.users.map((u) => u.id)).toEqual([10, 11, 20]);
    expect(lines(plan, { table: 'users' })).toEqual([]);
    expect(plan.manual).toEqual([]);
  });

  it('still stops for a contradictory or an unknown super_admin flag', () => {
    const plan = planTransform(
      scene({
        users: [
          user('21', null, { role: '1', super_admin: 'true' }),
          user('22', null, { role: '1', super_admin: null }),
        ],
      }),
      { includeSystemUsers: true }
    );
    expect(plan.manual).toEqual([
      { table: 'users', id: '21', code: 'role_super_admin_contradiction' },
      { table: 'users', id: '22', code: 'super_admin_invalid' },
    ]);
    expect(lines(plan)).toEqual([]);
  });

  it.each([
    ['super_admin_password_hash_malformed', { encrypted_password: 'broken' }],
    ['super_admin_no_identifier', { email: null, username: ' ' }],
    ['super_admin_no_password', { encrypted_password: '' }],
    ['super_admin_no_password', { encrypted_password: null }],
  ])(
    '%s: stops the run, since nobody could repair the super_admin',
    (code, extra) => {
      const plan = planTransform(scene({ users: [user('21', null, extra)] }), {
        includeSystemUsers: true,
      });
      expect(plan.manual).toEqual([{ table: 'users', id: '21', code }]);
      expect(plan.canonical.users.map((u) => u.id)).toEqual([10, 11]);
      expect(statuses(plan, 'users')).toEqual({ imported: 2, manual: 1 });
      expect(lines(plan)).toEqual([]);
    }
  );

  it('only an imported super_admin needs a password', () => {
    const users = [
      user('21', null, { encrypted_password: '' }),
      member('22', '1', { encrypted_password: '' }),
    ];
    const archived = planTransform(scene({ users }));
    expect(archived.manual).toEqual([]);
    expect(archived.canonical.users.map((u) => u.id)).toEqual([10, 11, 22]);
    expect(archived.canonical.users.at(-1)).toMatchObject({
      is_active: 1,
      password_verifier: null,
    });
    const system = planTransform(scene({ users }), {
      includeSystemUsers: true,
    });
    expect(system.manual).toEqual([
      { table: 'users', id: '21', code: 'super_admin_no_password' },
    ]);
    expect(system.canonical.users.map((u) => u.id)).toEqual([10, 11, 22]);
  });

  it('a row that only follows from an archived one does not count', () => {
    const plan = planTransform(
      scene(
        {
          users: [user('20', null, { role: '1', super_admin: 'false' })],
          active_storage_attachments: [
            attachment('1', 'User', '20', '100'),
            attachment(
              '2',
              'ActiveStorage::VariantRecord',
              '5',
              '101',
              'image'
            ),
          ],
          active_storage_variant_records: [
            { id: '5', blob_id: '100', variation_digest: 'd' },
          ],
        },
        ['100', '101']
      ),
      { includeSystemUsers: true }
    );
    expect(lines(plan)).toEqual([
      'null | active_storage_attachments | 1 | media_owner_not_imported | archived | null | false',
      'null | active_storage_attachments | 2 | media_owner_not_imported | archived | null | false',
      'null | active_storage_variant_records | 5 | media_owner_not_imported | archived | null | false',
      'null | users | 20 | role_requires_community | archived | null | true',
    ]);
    expect(statuses(plan, 'active_storage_attachments')).toEqual({
      excluded_dependency: 2,
    });
    expect(plan.manual).toEqual([]);
    expect(plan.overLimit).toEqual([]);
  });

  it('the media of an owner that a rule did not leave out still stops', () => {
    const plan = planTransform(
      scene(
        {
          stories: [story('50', '1', { created_at: 'yesterday' })],
          media: [{ id: '70', story_id: '50' }],
          active_storage_attachments: [
            attachment('1', 'Media', '70', '100', 'media'),
          ],
        },
        ['100']
      )
    );
    expect(plan.manual).toEqual(
      expect.arrayContaining([
        { table: 'stories', id: '50', code: 'timestamp_invalid' },
        { table: 'media', id: '70', code: 'media_owner_not_imported' },
        {
          table: 'active_storage_attachments',
          id: '1',
          code: 'media_owner_not_imported',
        },
      ])
    );
  });
});

describe('accounts: the stricter side', () => {
  const rowOf = (plan: Plan, id: number) =>
    plan.canonical.users.find((u) => u.id === id);

  /** No two imported accounts share a username, an email in one community, or a username with an email. */
  function expectNoConflict(plan: Plan): void {
    const users = plan.canonical.users;
    const usernames = users
      .map((u) => u.username_normalized)
      .filter((v) => v !== null);
    expect(new Set(usernames).size).toBe(usernames.length);
    const emails = users
      .map((u) => u.community_id + ':' + u.email_normalized)
      .filter((v) => !v.endsWith(':null'));
    expect(new Set(emails).size).toBe(emails.length);
    for (const a of users) {
      for (const b of users) {
        if (a !== b) {
          expect(
            a.username_normalized === b.email_normalized &&
              a.username_normalized !== null
          ).toBe(false);
        }
      }
    }
  }

  it('email_collision: every account of the conflict loses the disputed email', () => {
    const plan = run({
      users: [
        member('20', '1', { email: 'Shared@Example.test' }),
        member('21', '1', { email: 'shared@example.test', username: null }),
      ],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      email: null,
      email_normalized: null,
      username: 'person20',
      is_active: 1,
    });
    // without another identifier the account cannot sign in until an admin gives it one
    expect(rowOf(plan, 21)).toMatchObject({
      email: null,
      email_normalized: null,
      username: null,
      is_active: 0,
    });
    expect(lines(plan, { table: 'users' })).toEqual([
      '1 | users | 20 | email_collision | repaired | email | true',
      '1 | users | 21 | email_collision | inactive | email | true',
    ]);
    expect(plan.archivedFields).toContainEqual({
      table: 'users',
      id: '20',
      column: 'email',
      disposition: 'ARCHIVE',
      value: 'Shared@Example.test',
    });
    expect(plan.manual).toEqual([]);
    expectNoConflict(plan);
  });

  it('three accounts with one email: each keeps only what nothing disputes', () => {
    const plan = run({
      users: [
        member('20', '1', { email: 'three@example.test' }),
        member('21', '1', { email: 'Three@example.test', username: null }),
        member('22', '1', { email: 'three@example.test', username: null }),
      ],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      email: null,
      username: 'person20',
      is_active: 1,
    });
    expect(rowOf(plan, 21)).toMatchObject({
      email: null,
      username: null,
      is_active: 0,
    });
    expect(rowOf(plan, 22)).toMatchObject({
      email: null,
      username: null,
      is_active: 0,
    });
    expect(lines(plan, { table: 'users' })).toEqual([
      '1 | users | 20 | email_collision | repaired | email | true',
      '1 | users | 21 | email_collision | inactive | email | true',
      '1 | users | 22 | email_collision | inactive | email | true',
    ]);
    expectNoConflict(plan);
  });

  it('username_collision: every account of the conflict loses the disputed username', () => {
    const plan = run({
      users: [
        member('20', '1', { username: 'Twice' }),
        member('21', '2', { username: 'twice', email: null }),
      ],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      username: null,
      username_normalized: null,
      email: 'person20@example.test',
      is_active: 1,
    });
    expect(rowOf(plan, 21)).toMatchObject({
      username: null,
      username_normalized: null,
      email: null,
      is_active: 0,
    });
    expect(lines(plan, { table: 'users' })).toEqual([
      '1 | users | 20 | username_collision | repaired | username | true',
      '2 | users | 21 | username_collision | inactive | username | true',
    ]);
    expectNoConflict(plan);
  });

  it('an email that is allowed in two communities stays', () => {
    const plan = run({
      users: [
        member('20', '1', { email: 'shared@example.test' }),
        member('21', '2', { email: 'Shared@example.test' }),
      ],
    });
    // The same address in another community disputes nothing.
    expect(plan.repairs).toEqual([]);
    expect(rowOf(plan, 20)).toMatchObject({
      email: 'shared@example.test',
      username: 'person20',
      is_active: 1,
    });
    expect(rowOf(plan, 21)).toMatchObject({
      email: 'Shared@example.test',
      username: 'person21',
      is_active: 1,
    });
  });

  it('identifier_cross_kind_collision: a username that is the email of another account', () => {
    const plan = run({
      users: [
        member('20', '1', { username: 'person21@example.test' }),
        member('21', '1'),
      ],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      username: null,
      email: 'person20@example.test',
    });
    expect(rowOf(plan, 21)).toMatchObject({
      email: null,
      username: 'person21',
    });
    expect(lines(plan, { table: 'users' })).toEqual([
      '1 | users | 20 | identifier_cross_kind_collision | repaired | username | true',
      '1 | users | 21 | identifier_cross_kind_collision | repaired | email | true',
    ]);
    expectNoConflict(plan);
  });

  it('three accounts across kinds: the conflict is followed until nothing changes', () => {
    // 20's username is the email of 21; 21's username is the email of 22
    const plan = run({
      users: [
        member('20', '1', { username: 'person21@example.test', email: null }),
        member('21', '1', { username: 'person22@example.test' }),
        member('22', '1', { email: 'person22@example.test' }),
      ],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      username: null,
      email: null,
      is_active: 0,
    });
    expect(rowOf(plan, 21)).toMatchObject({
      username: null,
      email: null,
      is_active: 0,
    });
    expect(rowOf(plan, 22)).toMatchObject({
      username: 'person22',
      email: null,
      is_active: 1,
    });
    expect(lines(plan, { table: 'users' })).toEqual([
      '1 | users | 20 | identifier_cross_kind_collision | inactive | username | true',
      '1 | users | 21 | identifier_cross_kind_collision | inactive | email | true',
      '1 | users | 21 | identifier_cross_kind_collision | inactive | username | true',
      '1 | users | 22 | identifier_cross_kind_collision | repaired | email | true',
    ]);
    expectNoConflict(plan);
  });

  it('one account loses both identifiers, each to the code that disputed it', () => {
    // 20's email is the username of 22; 20's username is the email of 21
    const plan = run({
      users: [
        member('20', '1', {
          username: 'shared@example.test',
          email: 'a@example.test',
        }),
        member('21', '1', { email: 'shared@example.test' }),
        member('22', '1', { username: 'a@example.test', email: null }),
      ],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      username: null,
      email: null,
      is_active: 0,
    });
    expect(rowOf(plan, 21)).toMatchObject({
      username: 'person21',
      email: null,
      is_active: 1,
    });
    expect(rowOf(plan, 22)).toMatchObject({
      username: null,
      email: null,
      is_active: 0,
    });
    expect(lines(plan, { table: 'users' })).toEqual([
      '1 | users | 20 | identifier_cross_kind_collision | inactive | email | true',
      '1 | users | 20 | identifier_cross_kind_collision | inactive | username | true',
      '1 | users | 21 | identifier_cross_kind_collision | repaired | email | true',
      '1 | users | 22 | identifier_cross_kind_collision | inactive | username | true',
    ]);
    expectNoConflict(plan);
  });

  it('the other identifier of an account stays when nothing disputes it', () => {
    const plan = run({
      users: [
        member('20', '1', { email: 'twice@example.test' }),
        member('21', '1', { email: 'twice@example.test' }),
      ],
    });
    for (const id of [20, 21]) {
      expect(rowOf(plan, id)).toMatchObject({
        username: 'person' + id,
        email: null,
        is_active: 1,
      });
    }
  });

  it('a super_admin who shares an email with a community account still stops the run', () => {
    const plan = planTransform(
      scene({
        users: [
          member('20', '1', { email: 'same@example.test' }),
          user('12', null, { email: 'same@example.test' }),
        ],
      }),
      { includeSystemUsers: true }
    );
    expect(plan.manual).toEqual([
      { table: 'users', id: '12', code: 'super_admin_email_collision' },
      { table: 'users', id: '20', code: 'super_admin_email_collision' },
    ]);
    expect(plan.repairs).toEqual([]);
  });

  it.each([
    ['role_missing', null],
    ['role_unknown', '7'],
  ] as const)('%s: an inactive viewer', (code, role) => {
    const plan = run({ users: [user('20', '1', { role })] });
    expect(rowOf(plan, 20)).toMatchObject({ role: 'viewer', is_active: 0 });
    expect(rowOf(plan, 10)).toMatchObject({ role: 'admin', is_active: 1 });
    expect(lines(plan)).toEqual([
      '1 | users | 20 | ' + code + ' | inactive | role | true',
    ]);
    expect(plan.manual).toEqual([]);
  });

  it('password_hash_malformed: inactive, without a verifier', () => {
    const plan = run({
      users: [user('20', '1', { encrypted_password: 'broken' })],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      is_active: 0,
      password_verifier: null,
      password_algorithm: null,
      email: 'person20@example.test',
    });
    expect(lines(plan)).toEqual([
      '1 | users | 20 | password_hash_malformed | inactive | encrypted_password | true',
    ]);
    expect(
      plan.archivedFields.find(
        (f) =>
          f.table === 'users' &&
          f.id === '20' &&
          f.column === 'encrypted_password'
      )
    ).toMatchObject({ disposition: 'ARCHIVE_RESTRICTED', value: 'broken' });
    expect(plan.manual).toEqual([]);
  });

  it('keeps the verifier of an account whose hash V2 can wrap', () => {
    const hash = '$2a$12$' + BCRYPT.slice(7);
    const plan = run({
      users: [user('20', '1', { encrypted_password: hash })],
    });
    expect(rowOf(plan, 20)).toMatchObject({
      is_active: 1,
      password_verifier: sha256Hex('$2b$12$' + BCRYPT.slice(7)),
    });
    expect(plan.repairs).toEqual([]);
  });
});

describe('each community keeps an active administrator who can sign in', () => {
  const stop = { table: 'communities', id: '1', code: 'no_active_admin' };

  it('stops when the last admin cannot sign in after the rules', () => {
    const plan = run({
      users: [user('10', '1', { encrypted_password: 'broken' })],
    });
    expect(plan.manual).toEqual([stop]);
  });

  it('stops when the last admin loses the last identifier', () => {
    const plan = run({
      users: [
        user('10', '1', { username: null }),
        member('20', '1', { email: 'person10@example.test' }),
      ],
    });
    expect(plan.manual).toEqual([stop]);
    expect(plan.canonical.users.find((u) => u.id === 10)).toMatchObject({
      is_active: 0,
    });
  });

  it('does not stop while another administrator can sign in', () => {
    const plan = run({
      users: [
        user('10', '1', { encrypted_password: 'broken' }),
        user('12', '1'),
      ],
    });
    expect(plan.manual).toEqual([]);
    expect(plan.canonical.users.find((u) => u.id === 10)).toMatchObject({
      is_active: 0,
    });
  });

  it('stops when the only administrator has no password', () => {
    const plan = run({ users: [user('10', '1', { encrypted_password: '' })] });
    expect(plan.manual).toEqual([stop]);
  });

  it('does not stop for a community that never had an administrator', () => {
    const plan = run({ users: [member('10', '1')] });
    expect(plan.manual).toEqual([]);
  });

  it('does not look at a community that is not selected', () => {
    const plan = planTransform(
      scene({ users: [user('11', '2', { encrypted_password: 'broken' })] }),
      { communities: ['one'] }
    );
    expect(plan.manual).toEqual([]);
  });
});

describe('limits', () => {
  /** Stories of community 1; the first `bad` have a date V2 cannot store. */
  const dated = (bad: number): SourceRow[] =>
    Array.from({ length: 2000 }, (_empty, n) =>
      story(String(1000 + n), '1', {
        date_interviewed: n < bad ? '12019-01-01 00:00:00' : null,
      })
    );
  /** Places of community 1; the first `bad` have a coordinate that is not a number. */
  const placed = (bad: number, total: number): SourceRow[] =>
    Array.from({ length: total }, (_empty, n) =>
      place(String(1000 + n), '1', n < bad ? { lat: 'x' } : {})
    );

  it('are 20 rows of one community, and 2 % of a table from five rows', () => {
    expect(REPAIR_ROW_LIMIT).toBe(20);
    expect(REPAIR_SHARE_MINIMUM).toBe(5);
  });

  it.each([
    [REPAIR_ROW_LIMIT - 1, false],
    [REPAIR_ROW_LIMIT, false],
    [REPAIR_ROW_LIMIT + 1, true],
  ] as const)('%i rows of one community: over the limit = %s', (bad, over) => {
    const plan = run({ stories: dated(bad) });
    expect(plan.overLimit).toEqual(
      over
        ? [
            {
              communityId: 1,
              count: bad,
              codes: { date_interviewed_invalid: bad },
            },
          ]
        : []
    );
  });

  it.each([
    ['below 2 %', 5, 251, false],
    ['at 2 %', 5, 250, false],
    ['under five rows', 4, 10, false],
    ['above 2 %', 5, 249, true],
  ] as const)(
    '%s: %i of %i places: over the limit = %s',
    (_label, bad, total, over) => {
      const plan = run({ places: placed(bad, total) });
      expect(plan.overLimit).toEqual(
        over
          ? [
              {
                communityId: 1,
                count: bad,
                codes: { coordinate_invalid: bad },
                table: { name: 'places', counted: bad, source: total },
              },
            ]
          : []
      );
    }
  );

  it('look at one community at a time', () => {
    const tables: Tables = {
      stories: [
        ...dated(REPAIR_ROW_LIMIT),
        ...dated(REPAIR_ROW_LIMIT).map((row) => ({
          ...row,
          id: '9' + row.id,
          community_id: '2',
        })),
      ],
    };
    expect(run(tables).overLimit).toEqual([]);
  });

  it('do not cover rows that belong to no community', () => {
    const plan = run({
      media: Array.from({ length: REPAIR_ROW_LIMIT + 5 }, (_empty, n) => ({
        id: String(100 + n),
        story_id: '9999',
      })),
    });
    expect(plan.repairs).toHaveLength(REPAIR_ROW_LIMIT + 5);
    expect(plan.overLimit).toEqual([]);
  });

  it('count a row once, with every code it has', () => {
    const twice = (n: number): SourceRow => ({
      ...place(String(3000 + n), '1', {
        lat: 'x',
        description: deep('Twice'),
      }),
    });
    const plan = run({
      places: [
        ...placed(20, 2000),
        ...Array.from({ length: 10 }, (_empty, n) => twice(n)),
      ],
    });
    expect(
      plan.repairs.filter((r) => r.code === 'description_unprocessable')
    ).toHaveLength(10);
    expect(plan.overLimit).toEqual([
      {
        communityId: 1,
        count: 30,
        codes: { coordinate_invalid: 30, description_unprocessable: 10 },
      },
    ]);
  });

  describe('--accept-repairs COMMUNITY_ID=COUNT', () => {
    const over = REPAIR_ROW_LIMIT + 1;
    const codes = { date_interviewed_invalid: over };

    it('lets the exact count that the owner approved through', () => {
      const plan = run(
        { stories: dated(over) },
        { acceptRepairs: { '1': over } }
      );
      expect(plan.overLimit).toEqual([]);
      expect(plan.repairs).toHaveLength(over);
    });

    it.each([[over - 1], [over + 1]] as const)(
      'stops for any other count (%i)',
      (approved) => {
        const plan = run(
          { stories: dated(over) },
          { acceptRepairs: { '1': approved } }
        );
        expect(plan.overLimit).toEqual([
          { communityId: 1, count: over, codes, approved },
        ]);
      }
    );

    it('stops when the count is not the approved one, also under the limit', () => {
      const plan = run({ stories: dated(3) }, { acceptRepairs: { '1': 5 } });
      expect(plan.overLimit).toEqual([
        {
          communityId: 1,
          count: 3,
          codes: { date_interviewed_invalid: 3 },
          approved: 5,
        },
      ]);
    });

    it('an approval for one community does not cover another', () => {
      const tables: Tables = {
        stories: [
          ...dated(over),
          ...dated(over).map((row) => ({
            ...row,
            id: '9' + row.id,
            community_id: '2',
          })),
        ],
      };
      expect(run(tables, { acceptRepairs: { '1': over } }).overLimit).toEqual([
        { communityId: 2, count: over, codes },
      ]);
    });
  });
});

describe('full and --community runs', () => {
  const tables: Tables = {
    places: [place('30', '1', { lat: 'x' }), place('31', '2', { lat: 'x' })],
    stories: [
      story('50', '1', { date_interviewed: 'spring' }),
      story('51', '2', { date_interviewed: 'spring' }),
    ],
    places_stories: [
      { id: '9', story_id: '50', place_id: '9001' },
      { id: '8', story_id: '51', place_id: '9001' },
    ],
  };

  it('give the selected community the same rows and the same report', () => {
    const full = run(tables);
    const scoped = run(tables, { communities: ['one'] });
    for (const table of [
      'communities',
      'places',
      'stories',
      'story_places',
    ] as const) {
      expect(
        scoped.canonical[table].filter((row) => row.community_id === 1)
      ).toEqual(full.canonical[table].filter((row) => row.community_id === 1));
    }
    expect(lines(scoped)).toEqual(
      lines(full).filter((line) => line.startsWith('1 |'))
    );
    expect(scoped.overLimit).toEqual([]);
    expect(full.overLimit).toEqual([]);
  });

  it('two runs give the same plan', () => {
    expect(JSON.stringify(run(tables))).toBe(JSON.stringify(run(tables)));
  });
});

describe('the report', () => {
  it('groups the rows by community and keeps the rest for the operator', () => {
    const plan = run({
      places: [place('30', '1', { lat: 'x' })],
      stories: [{ ...story('50', '1'), interviewer_id: '777' }],
      places_stories: [{ id: '9', story_id: '9000', place_id: '9001' }],
      media: [{ id: '70', story_id: '9999' }],
    });
    const report = buildMigrationReport(plan.repairs);
    expect(report.communities).toEqual([
      {
        communityId: 1,
        totals: {
          rows: 2,
          counted: 2,
          repaired: 1,
          inactive: 0,
          leftOut: 1,
          archived: 0,
        },
        rows: [
          {
            table: 'places',
            id: '30',
            code: 'coordinate_invalid',
            action: 'repaired',
            field: 'lat,long',
            counted: true,
          },
          {
            table: 'stories',
            id: '50',
            code: 'dangling_reference',
            action: 'left_out',
            field: 'interviewer_id',
            counted: true,
          },
        ],
      },
    ]);
    expect(report.operator).toEqual({
      totals: {
        rows: 2,
        counted: 2,
        repaired: 0,
        inactive: 0,
        leftOut: 1,
        archived: 1,
      },
      byCode: { media_story_missing: 1, orphan_edge: 1 },
      rows: [
        {
          table: 'media',
          id: '70',
          code: 'media_story_missing',
          action: 'archived',
          field: null,
          counted: true,
        },
        {
          table: 'places_stories',
          id: '9',
          code: 'orphan_edge',
          action: 'left_out',
          field: null,
          counted: true,
        },
      ],
    });
    expect(report.byCode).toEqual({
      coordinate_invalid: 1,
      dangling_reference: 1,
      media_story_missing: 1,
      orphan_edge: 1,
    });
    expect(report.totals).toEqual({
      rows: 4,
      counted: 4,
      repaired: 1,
      inactive: 0,
      leftOut: 2,
      archived: 1,
    });
  });

  it('counts a row that only follows from another one as a row, not for the limits', () => {
    const plan = planTransform(
      scene(
        {
          users: [user('20', null, { role: '1', super_admin: 'false' })],
          active_storage_attachments: [attachment('1', 'User', '20', '100')],
        },
        ['100']
      ),
      { includeSystemUsers: true }
    );
    const report = buildMigrationReport(plan.repairs);
    expect(report.communities).toEqual([]);
    expect(report.operator.totals).toEqual({
      rows: 2,
      counted: 1,
      repaired: 0,
      inactive: 0,
      leftOut: 0,
      archived: 2,
    });
    expect(report.operator.rows.map((row) => [row.id, row.counted])).toEqual([
      ['1', false],
      ['20', true],
    ]);
  });

  it('has a warning with table and id for every row, as the other defaults have', () => {
    const plan = run({
      places: [place('30', '1', { lat: 'x' })],
      users: [member('20', '1', { encrypted_password: 'broken' })],
      places_stories: [{ id: '9', story_id: '500', place_id: '9001' }],
      stories: [story('500', '1')],
    });
    expect(plan.repairs.length).toBeGreaterThan(0);
    for (const entry of plan.repairs) {
      expect(plan.warnings).toContainEqual({
        code: entry.code,
        table: entry.table,
        id: entry.id,
      });
    }
  });

  it('holds no value and no name', () => {
    const secret = 'Secreto de la comunidad';
    const plan = run({
      communities: [community('1', { slug: 'one', public: null })],
      places: [place('30', '1', { name: secret, lat: secret, long: secret })],
      speakers: [speaker('40', '1', { name: secret, birthdate: secret })],
      stories: [
        story('50', '1', {
          title: secret,
          date_interviewed: secret,
          desc: '<div>'.repeat(129) + secret + '</div>'.repeat(129),
          interviewer_id: '777',
        }),
      ],
      media_links: [
        {
          id: '7',
          story_id: '50',
          url: 'javascript:' + secret,
          created_at: STAMP,
          updated_at: STAMP,
        },
      ],
      users: [
        user('20', '1', {
          role: secret,
          email: secret + '@example.test',
          username: secret,
          encrypted_password: secret,
          name: secret,
        }),
        member('21', '1', {
          email: 'person20@example.test',
          username: secret + '2',
        }),
        member('22', '1', { email: 'person20@example.test' }),
      ],
      places_stories: [{ id: '9', story_id: '50', place_id: '9001' }],
    });
    expect(plan.repairs.map((r) => r.code).sort()).toEqual(
      expect.arrayContaining([
        'birthdate_invalid',
        'coordinate_invalid',
        'date_interviewed_invalid',
        'description_unprocessable',
        'email_collision',
        'password_hash_malformed',
        'place_missing',
        'public_invalid',
        'role_unknown',
        'url_invalid',
      ])
    );
    for (const output of [
      plan.repairs,
      buildMigrationReport(plan.repairs),
      plan.warnings,
      plan.manual,
    ].map((value) => JSON.stringify(value))) {
      expect(output).not.toMatch(
        /secreto|de\.la|Comunidad|Place|Speaker|Story/
      );
      expect(output).not.toContain('example.test');
    }
  });
});

describe('every code of the rules', () => {
  /** What a rule does with a row that has the code. */
  const ACTIONS: Record<string, RepairAction[]> = {
    date_interviewed_invalid: ['repaired'],
    birthdate_invalid: ['repaired'],
    coordinate_invalid: ['repaired'],
    coordinate_out_of_range: ['repaired'],
    decimal_invalid: ['repaired'],
    bounds_inverted: ['repaired'],
    projection_unknown: ['repaired'],
    public_invalid: ['repaired'],
    description_unprocessable: ['repaired'],
    orphan_edge: ['left_out'],
    story_missing: ['left_out'],
    place_missing: ['left_out'],
    speaker_missing: ['left_out'],
    dangling_reference: ['left_out'],
    cross_community_reference: ['left_out'],
    url_missing: ['left_out'],
    url_invalid: ['left_out'],
    media_story_missing: ['archived'],
    attachment_unattributable: ['archived'],
    attachment_role_unknown: ['archived'],
    variant_unattributable: ['archived'],
    null_community_user: ['archived'],
    role_requires_community: ['archived'],
    no_identifier: ['inactive'],
    // repaired while the account keeps an identifier, inactive without one
    email_collision: ['repaired', 'inactive'],
    username_collision: ['repaired', 'inactive'],
    identifier_cross_kind_collision: ['repaired', 'inactive'],
    role_missing: ['inactive'],
    role_unknown: ['inactive'],
    password_hash_malformed: ['inactive'],
  };

  /** One source row for every code, in two communities and in no community. */
  const sceneOfAll: Tables = {
    communities: [community('2', { slug: 'two', public: 'maybe' })],
    places: [
      place('30', '1', { lat: 'north' }),
      place('31', '1', { lat: '999' }),
      place('32', '2'),
    ],
    speakers: [speaker('40', '1', { birthdate: 'spring' })],
    stories: [
      {
        ...story('50', '1', { date_interviewed: '12019-01-01 00:00:00' }),
        interviewer_id: '777',
        interview_location_id: '32',
      },
      story('51', '1', { desc: deep('Kept <b>text</b>') }),
    ],
    themes: [
      theme('60', '1', { zoom: 'ten' }),
      theme('61', '2', {
        sw_boundary_lat: '-1',
        ne_boundary_lat: '-2',
        map_projection: '99',
      }),
    ],
    places_stories: [
      { id: '9', story_id: '9000', place_id: '9001' },
      { id: '10', story_id: '50', place_id: '9001' },
      { id: '11', story_id: '9000', place_id: '32' },
    ],
    speaker_stories: [{ id: '12', story_id: '50', speaker_id: '9001' }],
    media_links: [
      { id: '7', story_id: '50', url: null },
      { id: '8', story_id: '50', url: 'javascript:alert(1)' },
    ],
    media: [{ id: '71', story_id: '9999' }],
    active_storage_attachments: [
      attachment('1', 'Place', '9999', '100', 'file'),
      attachment('2', 'Community', '1', '100', 'logo'),
    ],
    active_storage_variant_records: [
      { id: '5', blob_id: '101', variation_digest: 'd' },
    ],
    users: [
      member('22', '1', { email: 'twice@example.test' }),
      member('23', '1', { email: 'Twice@example.test' }),
      member('24', '1', { username: 'Twice' }),
      member('25', '2', { username: 'twice' }),
      member('26', '1', { username: 'person27@example.test' }),
      member('27', '1'),
      member('31', '1', { email: null, username: null }),
      user('28', '1', { role: null }),
      user('29', '1', { role: '7' }),
      user('30', '1', { encrypted_password: 'broken' }),
      user('20', null, { role: '1', super_admin: 'false' }),
    ],
  };

  it('is found once in a scene that has a row for each, and stops nothing', () => {
    const plan = planTransform(scene(sceneOfAll, ['100', '101']));
    // The one code that needs --include-system-users.
    const system = planTransform(
      scene({ users: [user('21', null, { role: '1', super_admin: 'false' })] }),
      { includeSystemUsers: true }
    );
    const found = [...plan.repairs, ...system.repairs];
    expect([...new Set(found.map((entry) => entry.code))].sort()).toEqual(
      Object.keys(ACTIONS).sort()
    );
    expect(plan.manual).toEqual([]);
    expect(system.manual).toEqual([]);
    for (const entry of found) {
      expect(ACTIONS[entry.code], entry.code).toContain(entry.action);
    }
  });

  it('has one report line per row and field, with its action', () => {
    const plans = [
      planTransform(scene(sceneOfAll, ['100', '101'])),
      planTransform(
        scene({
          users: [user('21', null, { role: '1', super_admin: 'false' })],
        }),
        { includeSystemUsers: true }
      ),
    ];
    const pick = ({
      table,
      id,
      code,
      action,
      field,
      counted,
      communityId,
    }: Repair) => ({
      table,
      id,
      code,
      action,
      field,
      counted,
      communityId,
    });
    for (const plan of plans) {
      const report = buildMigrationReport(plan.repairs);
      // A community's rows under its id; the others as rows of no community.
      const reported = [
        ...report.communities.flatMap((part) =>
          part.rows.map((row) => ({ ...row, communityId: part.communityId }))
        ),
        ...report.operator.rows.map((row) => ({
          ...row,
          communityId: null,
        })),
      ];
      // A report puts the rows of no community last; the order is not the point.
      const byKey = (a: {
        communityId: number | null;
        table: string;
        id: string;
        code: string;
        field: string | null;
      }) => JSON.stringify([a.communityId, a.table, a.id, a.code, a.field]);
      const sorted = (rows: ReturnType<typeof pick>[]) =>
        [...rows].sort((a, b) => (byKey(a) < byKey(b) ? -1 : 1));
      expect(sorted(reported)).toEqual(sorted(plan.repairs.map(pick)));
      // Where, which row, why and what was done: a report line holds nothing else.
      for (const row of reported) {
        expect(Object.keys(row).sort()).toEqual([
          'action',
          'code',
          'communityId',
          'counted',
          'field',
          'id',
          'table',
        ]);
      }
      for (const [code, count] of Object.entries(report.byCode)) {
        expect(
          plan.repairs.filter((entry) => entry.code === code),
          code
        ).toHaveLength(count);
      }
    }
  });
});

describe('what a run prints and throws for the rules', () => {
  const secret = 'Secreto de la comunidad';

  it('--accept-repairs COMMUNITY_ID=COUNT: repeatable, one count for one community', () => {
    expect(parseAcceptRepairs(['12=7', '3=0'])).toEqual({ '12': 7, '3': 0 });
    expect(parseAcceptRepairs([])).toEqual({});
    for (const value of ['12', '12=x', 'a=7', '12=7=8', '12=-1', '012=7']) {
      expect(() => parseAcceptRepairs([value]), value).toThrow(
        '--accept-repairs needs COMMUNITY_ID=COUNT, for example 12=7'
      );
    }
    expect(() => parseAcceptRepairs(['12=7', '12=8'])).toThrow(
      '--accept-repairs names one community twice; give one count for it'
    );
  });

  it('one community over a limit: its id, its count and its codes', () => {
    expect(
      repairLimitLine({
        communityId: 12,
        count: 21,
        codes: { date_interviewed_invalid: 21 },
      })
    ).toBe(
      '  community 12: 21 repaired or left-out rows, more than 20 [date_interviewed_invalid 21]'
    );
    expect(
      repairLimitLine({
        communityId: 3,
        count: 5,
        codes: { coordinate_invalid: 5 },
        table: { name: 'places', counted: 5, source: 90 },
      })
    ).toBe(
      '  community 3: 5 repaired or left-out rows (5 of 90 in places, more than 2 %) [coordinate_invalid 5]'
    );
    expect(
      repairLimitLine({
        communityId: 4,
        count: 2,
        codes: { url_missing: 2 },
        approved: 9,
      })
    ).toBe(
      '  community 4: 2 repaired or left-out rows, but 9 approved [url_missing 2]'
    );
  });

  it('stops the run with every such community, and no value', () => {
    const plan = run({
      places: Array.from({ length: REPAIR_ROW_LIMIT + 1 }, (_empty, n) =>
        place(String(1000 + n), '1', { lat: secret, name: secret })
      ),
    });
    const error = new RepairsOverLimitError(plan.overLimit);
    expect(error.name).toBe('RepairsOverLimitError');
    expect(error.message).toBe(
      'Transform stopped: 1 community has more rows repaired or left out by the rules than the limits allow. ' +
        'Correct the source in V1 and capture again. For a count the owner approved, ' +
        'pass --accept-repairs COMMUNITY_ID=COUNT with exactly that count:\n' +
        '  community 1: 21 repaired or left-out rows, more than 20 [coordinate_invalid 21]'
    );
    expect(error.communities).toEqual([
      { communityId: 1, count: 21, codes: { coordinate_invalid: 21 } },
    ]);
    expect(error.message).not.toMatch(/secreto|comunidad/i);
  });

  it('prints counts by code on the console, and no row', () => {
    const plan = run({
      places: Array.from({ length: 5 }, (_empty, n) =>
        place(String(1000 + n), '1', { lat: secret, name: secret })
      ),
      media: [{ id: '70', story_id: '9999' }],
    });
    const report = buildMigrationReport(plan.repairs);
    const lines = repairSummaryLines(repairCounts(report));
    expect(lines).toEqual([
      'Rows repaired or left out by the rules (migration-report.json): 5 source rows in 1 community ' +
        '(5 repaired, 0 made inactive, 0 left out, 0 archived; 5 counted toward the limits), ' +
        'and 1 row that belongs to no community (0 repaired, 0 made inactive, 0 left out, 1 archived).',
      '  By code: coordinate_invalid 5, media_story_missing 1',
      '  No community, by code: media_story_missing 1',
    ]);
    expect(lines.join('\n')).not.toMatch(/secreto|comunidad/i);
  });

  it('counts a row of no community once', () => {
    const plan = run({
      places: [place('30', '1', { lat: 'x' })],
      media: ['70', '71', '72'].map((id) => ({ id, story_id: '9999' })),
    });
    const report = buildMigrationReport(plan.repairs);
    expect(repairSummaryLines(repairCounts(report))[0]).toBe(
      'Rows repaired or left out by the rules (migration-report.json): 1 source row in 1 community ' +
        '(1 repaired, 0 made inactive, 0 left out, 0 archived; 1 counted toward the limits), ' +
        'and 3 rows that belong to no community (0 repaired, 0 made inactive, 0 left out, 3 archived).'
    );
  });
});
