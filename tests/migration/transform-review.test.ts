/**
 * The findings B1, B2 and M1 to M8 of the review of the automatic rules
 * (#490): pure planning with in-memory bundles.
 */
import { describe, expect, it } from 'vitest';
import type { SourceRow } from '../../src/migration/v2/bundle-reader.js';
import {
  planTransform,
  type TransformPlan,
} from '../../src/migration/v2/plan.js';
import {
  buildMigrationReport,
  repairCounts,
} from '../../src/migration/v2/report.js';
import { repairSummaryLines } from '../../src/migration/v2/transform.js';
import {
  STAMP,
  attachment,
  deep,
  lines,
  member,
  place,
  run,
  scene,
  speaker,
  statuses,
  story,
  theme,
  user,
  type Tables,
} from './rules-scene.js';

const personOf = (extra: Partial<SourceRow> = {}): SourceRow =>
  user('20', null, { role: '1', super_admin: 'false', ...extra });
const idsOf = (plan: TransformPlan, table: string): string[] =>
  plan.archivedRows.filter((row) => row.table === table).map((r) => r.id);

describe('B1: media of an archived person', () => {
  it.each([
    ['a user without a community', personOf()],
    ['an archived super_admin', user('20', null)],
  ])(
    'the photo of %s is archived and reported in a full run',
    (_label, person) => {
      const plan = planTransform(
        scene(
          {
            users: [person],
            active_storage_attachments: [
              attachment('1', 'User', '20', '100'),
              attachment('2', 'ActiveStorage::Blob', '100', '101', 'preview'),
            ],
            active_storage_variant_records: [
              { id: '5', blob_id: '100', variation_digest: 'd' },
            ],
          },
          ['100', '101']
        )
      );
      expect(idsOf(plan, 'active_storage_attachments')).toEqual(['1', '2']);
      expect(idsOf(plan, 'active_storage_variant_records')).toEqual(['5']);
      expect(lines(plan, { code: 'media_owner_not_imported' })).toEqual([
        'null | active_storage_attachments | 1 | media_owner_not_imported | archived | null | false',
        'null | active_storage_attachments | 2 | media_owner_not_imported | archived | null | false',
        'null | active_storage_variant_records | 5 | media_owner_not_imported | archived | null | false',
      ]);
      expect(plan.pendingMedia.archivedAttachments).toEqual([
        { id: '1', blobId: '100' },
        { id: '2', blobId: '101' },
      ]);
      expect(plan.manual).toEqual([]);
    }
  );
});

describe('B2: files and the limits', () => {
  const unknownType = (count: number): Tables => ({
    stories: [story('50', '1')],
    active_storage_attachments: Array.from({ length: count }, (_empty, n) =>
      attachment(String(n + 1), 'Story', '50', '100')
    ),
    active_storage_variant_records: [
      { id: '5', blob_id: '100', variation_digest: 'd' },
    ],
  });

  it('a record type V2 does not know stops the run', () => {
    const plan = planTransform(scene(unknownType(25), ['100']));
    expect(plan.repairs).toEqual([]);
    expect(
      plan.manual.filter((m) => m.code === 'attachment_unattributable')
    ).toHaveLength(25);
    expect(plan.manual).toContainEqual({
      table: 'active_storage_variant_records',
      id: '5',
      code: 'variant_unattributable',
    });
  });

  it('a scoped run does not select such a row', () => {
    const plan = planTransform(scene(unknownType(1), ['100']), {
      communities: ['one'],
    });
    expect(statuses(plan, 'active_storage_attachments')).toEqual({
      not_selected: 1,
    });
    expect(plan.manual).toEqual([]);
  });

  it('rows that surely have no community have no limit, and are printed by code', () => {
    const plan = run({
      media: Array.from({ length: 25 }, (_empty, n) => ({
        id: String(100 + n),
        story_id: '9999',
      })),
    });
    expect(plan.overLimit).toEqual([]);
    expect(
      repairSummaryLines(repairCounts(buildMigrationReport(plan.repairs, plan)))
    ).toContain('  No community, by code: media_story_missing 25');
  });
});

describe('M1 and M2: map settings', () => {
  it('two rules never archive one column twice', () => {
    const plan = run({
      themes: [
        theme('60', '1', {
          sw_boundary_long: 'NaN',
          sw_boundary_lat: '10',
          ne_boundary_lat: '5',
        }),
      ],
    });
    const keys = plan.archivedFields.map((f) => f.table + f.id + f.column);
    expect(new Set(keys).size).toBe(keys.length);
    expect(lines(plan)).toEqual([
      '1 | themes | 60 | decimal_invalid | repaired | sw_boundary_lat,sw_boundary_long,ne_boundary_lat,ne_boundary_long | true',
    ]);
  });

  it.each([
    ['center_lat', 'center_lat,center_long'],
    ['center_long', 'center_lat,center_long'],
    [
      'ne_boundary_long',
      'sw_boundary_lat,sw_boundary_long,ne_boundary_lat,ne_boundary_long',
    ],
  ])('an invalid %s empties its whole group', (column, field) => {
    const plan = run({
      themes: [
        theme('60', '1', {
          center_lat: '1',
          center_long: '-55',
          sw_boundary_lat: '1',
          sw_boundary_long: '2',
          ne_boundary_lat: '3',
          ne_boundary_long: '4',
          [column]: 'NaN',
        }),
      ],
    });
    const map = plan.canonical.community_map_configs[0]!;
    const centre = field.startsWith('center');
    expect([map.center_latitude, map.center_longitude]).toEqual(
      centre ? [null, null] : [1, -55]
    );
    expect([
      map.south_west_latitude,
      map.south_west_longitude,
      map.north_east_latitude,
      map.north_east_longitude,
    ]).toEqual(centre ? [1, 2, 3, 4] : [null, null, null, null]);
    expect(lines(plan)).toEqual([
      '1 | themes | 60 | decimal_invalid | repaired | ' + field + ' | true',
    ]);
    expect(
      plan.archivedFields.filter(
        (f) => f.table === 'themes' && field.split(',').includes(f.column)
      )
    ).toHaveLength(field.split(',').length);
  });
});

describe('M3: every inactive account has a report row', () => {
  it.each([
    ['no email and a blank username', { email: null, username: '' }],
    ['only blanks', { email: ' ', username: '  ' }],
  ])('an account with %s', (_label, extra) => {
    const plan = run({ users: [member('20', '1', extra)] });
    expect(plan.canonical.users.find((u) => u.id === 20)).toMatchObject({
      is_active: 0,
      username: null,
    });
    expect(lines(plan)).toEqual([
      '1 | users | 20 | no_identifier | inactive | email,username | true',
    ]);
    expect(plan.warnings).toContainEqual({
      code: 'no_identifier',
      table: 'users',
      id: '20',
    });
  });
});

describe('M4: the administrators a community had', () => {
  it.each([['7'], [null]])(
    'a manager whose role %s is unknown is one',
    (role) => {
      const plan = run({ users: [user('10', '1', { role })] });
      expect(plan.manual).toEqual([
        { table: 'communities', id: '1', code: 'no_active_admin' },
      ]);
    }
  );

  it('a community that had none is reported, not as a row', () => {
    const plan = run({ users: [member('10', '1')] });
    expect(plan.manual).toEqual([]);
    expect(plan.overLimit).toEqual([]);
    expect(plan.communitiesWithoutAdmin).toEqual([1]);
    expect(plan.warnings).toContainEqual({
      code: 'community_without_admin',
      table: 'communities',
      id: '1',
    });
    const report = buildMigrationReport(plan.repairs, plan);
    expect(report.communitiesWithoutAdmin).toEqual([
      { communityId: 1, code: 'community_without_admin' },
    ]);
    expect(report.totals.rows).toBe(0);
    expect(repairSummaryLines(repairCounts(report))).toContain(
      'Communities that had no active administrator in V1 (community_without_admin): 1'
    );
  });
});

const SYSTEM = { includeSystemUsers: true };
const boss = (extra: Partial<SourceRow>): SourceRow =>
  user('30', null, { email: null, username: null, ...extra });

describe('M5: a super_admin conflicts in both directions', () => {
  const other = (extra: Partial<SourceRow>): SourceRow =>
    member('31', '1', { email: null, username: null, ...extra });

  it.each([
    ['super_admin_email_collision', { email: 'x@y' }, { email: 'X@y' }],
    ['super_admin_cross_kind_collision', { email: 'x@y' }, { username: 'x@y' }],
    ['super_admin_cross_kind_collision', { username: 'x@y' }, { email: 'x@y' }],
    ['super_admin_username_collision', { username: 'x' }, { username: 'X' }],
  ])('%s stops the run for both accounts', (code, superExtra, otherExtra) => {
    const plan = planTransform(
      scene({ users: [boss(superExtra), other(otherExtra)] }),
      SYSTEM
    );
    expect(plan.manual).toEqual([
      { table: 'users', id: '30', code },
      { table: 'users', id: '31', code },
    ]);
  });

  it('two super admins who share an identifier stop too', () => {
    const plan = planTransform(
      scene({
        users: [
          boss({ username: 'root' }),
          user('32', null, { username: 'root' }),
        ],
      }),
      SYSTEM
    );
    expect(plan.manual.map((m) => m.id)).toEqual(['30', '32']);
  });
});

describe('M6: a malformed id stays MANUAL', () => {
  it.each(['0', 'x', '', '01'])('a reference id "%s"', (ref) => {
    const plan = run({
      stories: [{ ...story('50', '1'), interviewer_id: ref }],
      speakers: [speaker('40', '1', { birthplace_id: ref })],
    });
    expect(plan.manual).toEqual([
      { table: 'speakers', id: '40', code: 'reference_invalid' },
      { table: 'stories', id: '50', code: 'reference_invalid' },
    ]);
    expect(plan.repairs).toEqual([]);
  });

  it.each([
    [
      'a variant of blob 0',
      {
        active_storage_variant_records: [
          { id: '5', blob_id: '0', variation_digest: 'd' },
        ],
      },
    ],
    [
      'a preview of blob 0',
      {
        active_storage_attachments: [
          attachment('1', 'ActiveStorage::Blob', '0', '100', 'preview'),
        ],
      },
    ],
    [
      'a file that names blob 0',
      { active_storage_attachments: [attachment('1', 'Place', '9999', '0')] },
    ],
  ] as Array<[string, Tables]>)('%s is not a sure orphan', (_label, tables) => {
    const plan = planTransform(scene(tables, ['100']));
    expect(plan.repairs).toEqual([]);
    expect(plan.manual).toHaveLength(1);
  });
});

describe('M7: full and --community runs agree on accounts', () => {
  const twins: Tables = {
    users: [
      member('20', '1', { username: 'maria' }),
      member('21', '2', { username: 'Maria' }),
    ],
  };

  it('a --community run compares accounts with every community', () => {
    const full = run(twins);
    const scoped = run(twins, { communities: ['one'] });
    expect(lines(scoped)).toEqual(
      lines(full).filter((line) => line.startsWith('1 |'))
    );
    expect(lines(scoped)).toHaveLength(1);
    expect(scoped.canonical.users).toEqual(
      full.canonical.users.filter((u) => u.community_id === 1)
    );
    expect(statuses(scoped, 'users')).toEqual({
      imported: 2,
      not_selected: 2,
    });
  });

  it('a super admin conflicts with an account of another community', () => {
    const plan = planTransform(
      scene({
        users: [
          boss({ username: 'x' }),
          member('31', '2', { username: 'x', email: null }),
        ],
      }),
      { ...SYSTEM, communities: ['one'] }
    );
    expect(plan.manual).toEqual([
      { table: 'users', id: '30', code: 'super_admin_username_collision' },
    ]);
  });

  it('a partial capture says that the comparison is incomplete', () => {
    const bundle = scene(twins);
    (bundle.manifest as unknown as { complete: boolean }).complete = false;
    (
      bundle.manifest.blobSelection as unknown as { communities: unknown[] }
    ).communities = [{ id: 1, slug: 'one' }];
    const plan = planTransform(bundle, { communities: ['one'] });
    const report = buildMigrationReport(plan.repairs, plan);
    expect(report.accountComparison).toBe('incomplete');
    expect(repairSummaryLines(repairCounts(report)).join('\n')).toContain(
      'comparison of accounts is incomplete'
    );
    const whole = run(twins);
    expect(buildMigrationReport(whole.repairs, whole).accountComparison).toBe(
      'complete'
    );
  });
});

describe('M8: one count of source rows', () => {
  it('is the same in the report and in the limits', () => {
    const plan = run(
      {
        places: [place('30', '1', { lat: 'x', description: deep('Twice') })],
        themes: [theme('60', '1', { zoom: 'x', pitch: 'x' })],
      },
      { acceptRepairs: { '1': 0 } }
    );
    const report = buildMigrationReport(plan.repairs, plan);
    expect(report.totals).toMatchObject({ rows: 2, repaired: 2 });
    expect(report.byCode).toEqual({
      coordinate_invalid: 1,
      decimal_invalid: 1,
      description_unprocessable: 1,
    });
    expect(plan.overLimit[0]).toMatchObject({
      count: 2,
      codes: report.byCode,
    });
  });
});

describe('one pass over the collisions is enough', () => {
  it('a chain of conflicts leaves none', () => {
    const chain: Array<[string | null, string]> = [
      [null, 'a@x'],
      ['a@x', 'b@x'],
      ['b@x', 'c@x'],
      ['c@x', 'd@x'],
      ['d@x', 'free'],
    ];
    const plan = run({
      users: chain.map(([email, username], n) =>
        member(String(20 + n), '1', {
          email,
          username,
          created_at: STAMP,
        })
      ),
    });
    expect(
      plan.canonical.users
        .filter((u) => (u.id as number) >= 20)
        .map((u) => [u.email, u.username])
    ).toEqual([
      [null, null],
      [null, null],
      [null, null],
      [null, null],
      [null, 'free'],
    ]);
  });
});
