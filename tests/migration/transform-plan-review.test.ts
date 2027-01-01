import { describe, expect, it } from 'vitest';
import type {
  SourceRow,
  VerifiedBundle,
} from '../../src/migration/v2/bundle-reader.js';
import { planTransform } from '../../src/migration/v2/plan.js';
import { storyVisibilityFromPhysical } from '../../src/policy/canonical-state.js';
import { createCommunitySchema } from '../../src/shared/schemas/communities.js';

const BCRYPT = '$2b$10$' + 'abcdefghijklmnopqrstuu' + 'A'.repeat(31);
const STAMP = '2024-01-02 03:04:05';

type Tables = Record<string, SourceRow[]>;

function bundleOf(
  tables: Tables,
  manifest: {
    complete?: boolean;
    captured?: Array<{ id: string; slug: string | null }>;
  } = {}
): VerifiedBundle {
  const complete = manifest.complete ?? true;
  return {
    dir: '/nonexistent',
    manifestSha256: 'x',
    manifest: {
      complete,
      blobSelection: {
        mode: complete ? 'all' : 'community_allowlist',
        selectors: [],
        communities: manifest.captured ?? [],
      },
      tables: {},
      blobs: [],
    },
    tableNames: Object.keys(tables).sort(),
    rows: (table: string) => tables[table] ?? [],
    close: () => undefined,
  } as unknown as VerifiedBundle;
}

const community = (id: string, slug: string): SourceRow => ({
  id,
  name: 'Community ' + id,
  slug,
  description: null,
  public: 'true',
  locale: 'en',
  country: null,
  beta: 'false',
  created_at: STAMP,
  updated_at: STAMP,
});

const user = (
  id: string,
  communityId: string | null,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  email: 'u' + id + '@example.test',
  username: 'user' + id,
  name: null,
  role: communityId === null ? '100' : '2',
  super_admin: communityId === null ? 'true' : 'false',
  community_id: communityId,
  encrypted_password: BCRYPT,
  created_at: STAMP,
  updated_at: STAMP,
  ...extra,
});

const story = (id: string, communityId: string): SourceRow => ({
  id,
  title: 'Story ' + id,
  desc: null,
  language: 'en',
  permission_level: '0',
  community_id: communityId,
  date_interviewed: null,
  interview_location_id: null,
  interviewer_id: null,
  created_at: STAMP,
  updated_at: STAMP,
});

const count = (
  plan: ReturnType<typeof planTransform>,
  table: string,
  status: 'archived' | 'not_selected'
): number => plan.statusCounts[table]?.[status] ?? 0;

describe('partial bundle guard', () => {
  const tables: Tables = {
    communities: [community('1', 'one'), community('2', 'two')],
  };
  const partial = (): VerifiedBundle =>
    bundleOf(tables, { complete: false, captured: [{ id: '1', slug: 'one' }] });

  it('refuses a full run over a partial capture', () => {
    expect(() => planTransform(partial())).toThrow(/partial capture/);
  });

  it('refuses a selection outside the captured selection', () => {
    expect(() => planTransform(partial(), { communities: ['two'] })).toThrow(
      /outside the partial bundle capture/
    );
    expect(() =>
      planTransform(partial(), { communities: ['one', '2'] })
    ).toThrow(/outside the partial bundle capture/);
  });

  it('accepts a subset of the captured selection', () => {
    const plan = planTransform(partial(), { communities: ['one'] });
    expect(plan.canonical.communities.map((c) => c.id)).toEqual([1]);
  });

  it('still allows a full run over a complete bundle', () => {
    const plan = planTransform(bundleOf(tables));
    expect(plan.canonical.communities).toHaveLength(2);
  });
});

describe('curriculum archiving', () => {
  const tables: Tables = {
    communities: [community('1', 'one'), community('2', 'two')],
    users: [user('10', '1'), user('11', '2'), user('12', null)],
    stories: [story('50', '1'), story('51', '2')],
    curriculums: [
      { id: '1', user_id: '10' },
      { id: '2', user_id: '11' },
      { id: '3', user_id: '12' },
      { id: '4', user_id: '999' },
      { id: '5', user_id: null },
    ],
    curriculum_stories: [
      { id: '1', curriculum_id: '1', story_id: '50' },
      { id: '2', curriculum_id: '2', story_id: '51' },
      { id: '3', curriculum_id: '3', story_id: '50' },
      { id: '4', curriculum_id: '4', story_id: null },
    ],
  };

  it('archives every curriculum and link in a full run, owner or not', () => {
    const plan = planTransform(bundleOf(tables));
    expect(count(plan, 'curriculums', 'archived')).toBe(5);
    expect(count(plan, 'curriculums', 'not_selected')).toBe(0);
    expect(count(plan, 'curriculum_stories', 'archived')).toBe(4);
  });

  it('archives only selected-community curriculums in a scoped run', () => {
    const plan = planTransform(bundleOf(tables), { communities: ['one'] });
    expect(count(plan, 'curriculums', 'archived')).toBe(1);
    expect(count(plan, 'curriculums', 'not_selected')).toBe(4);
    // link 1 (curriculum archived) and link 3 (story in community 1) archive
    expect(count(plan, 'curriculum_stories', 'archived')).toBe(2);
    expect(count(plan, 'curriculum_stories', 'not_selected')).toBe(2);
  });
});

describe('null-community users', () => {
  const tables: Tables = {
    communities: [community('1', 'one')],
    users: [
      user('10', '1'),
      user('12', null),
      user('13', null, { role: '2', super_admin: 'false' }),
    ],
  };

  it('full run archives a super_admin, and a user without a community by a rule', () => {
    const plan = planTransform(bundleOf(tables));
    expect(plan.canonical.users.map((u) => u.id)).toEqual([10]);
    expect(count(plan, 'users', 'archived')).toBe(2);
    expect(plan.manual).toEqual([]);
    expect(plan.repairs).toEqual([
      {
        table: 'users',
        id: '13',
        code: 'null_community_user',
        action: 'archived',
        field: null,
        communityId: null,
        counted: true,
      },
    ]);
    const archived = plan.archivedRows.map((r) => r.table + '#' + r.id);
    expect(archived).toEqual(expect.arrayContaining(['users#12', 'users#13']));
  });

  it('scoped run keeps not_selected with a warning', () => {
    const plan = planTransform(bundleOf(tables), { communities: ['one'] });
    expect(count(plan, 'users', 'not_selected')).toBe(2);
    expect(plan.manual).toEqual([]);
  });
});

describe('external media links', () => {
  const link = (id: string, url: string | null): SourceRow => ({
    id,
    story_id: '50',
    url,
    created_at: STAMP,
    updated_at: STAMP,
  });
  const tables: Tables = {
    communities: [community('1', 'one')],
    stories: [story('50', '1')],
    media_links: [
      link('1', 'https://example.test/a'),
      link('2', 'javascript:alert(1)'),
      link('3', 'not a url'),
      link('4', 'https://example.test/' + 'a'.repeat(2048)),
      link('5', 'ftp://example.test/file'),
    ],
  };

  it('imports safe links; unsafe or over-long ones are left out by a rule, the raw row archived', () => {
    const plan = planTransform(bundleOf(tables));
    expect(plan.canonical.external_media_links.map((l) => l.id)).toEqual([1]);
    expect(plan.manual.filter((m) => m.table === 'media_links')).toEqual([]);
    expect(
      plan.repairs
        .filter((r) => r.table === 'media_links')
        .map((r) => r.id + ':' + r.code + ':' + r.action)
    ).toEqual([
      '2:url_invalid:left_out',
      '3:url_invalid:left_out',
      '4:url_invalid:left_out',
      '5:url_invalid:left_out',
    ]);
    expect(count(plan, 'media_links', 'archived')).toBe(4);
    const archived = plan.archivedRows.filter((r) => r.table === 'media_links');
    expect(archived.map((r) => r.row.url)).toContain('javascript:alert(1)');
  });
});

describe('super_admin email collisions', () => {
  it('flags a null-community super_admin sharing an email with a community user', () => {
    const plan = planTransform(
      bundleOf({
        communities: [community('1', 'one')],
        users: [
          user('10', '1', { email: 'Shared@Example.test' }),
          user('12', null, { email: 'shared@example.test' }),
        ],
      }),
      { includeSystemUsers: true }
    );
    expect(plan.canonical.users).toHaveLength(0);
    expect(plan.manual.map((m) => m.id + ':' + m.code)).toEqual([
      '10:super_admin_email_collision',
      '12:super_admin_email_collision',
    ]);
  });

  it('does not flag distinct emails', () => {
    const plan = planTransform(
      bundleOf({
        communities: [community('1', 'one')],
        users: [user('10', '1'), user('12', null)],
      }),
      { includeSystemUsers: true }
    );
    expect(plan.canonical.users).toHaveLength(2);
  });
});

describe('over-length descriptions', () => {
  it('is a MANUAL code, not a warning', () => {
    const long = '<p>' + 'a'.repeat(60000) + '</p>';
    const plan = planTransform(
      bundleOf({
        communities: [{ ...community('1', 'one'), description: long }],
      })
    );
    expect(plan.manual).toContainEqual({
      table: 'communities',
      id: '1',
      code: 'description_exceeds_max_length',
    });
    expect(plan.warnings.map((w) => w.code)).not.toContain(
      'description_exceeds_max_length'
    );
  });
});

describe('story slug', () => {
  it('matches the runtime slug base', () => {
    const plan = planTransform(
      bundleOf({
        communities: [community('1', 'one')],
        stories: [{ ...story('50', '1'), title: 'Olá Mundo: A  História!' }],
      })
    );
    expect(plan.canonical.stories[0]?.slug).toBe('ola-mundo-a-historia-50');
  });
});

describe('stories without a known audience', () => {
  // Rails shows a story whose permission_level is NULL or out of range to the
  // editors and admins of its community, and to nobody else (owner decision
  // 2026-12-31).
  const run = (tables: Tables): ReturnType<typeof planTransform> =>
    planTransform(
      bundleOf({
        communities: [community('1', 'one'), community('2', 'two')],
        ...tables,
      })
    );
  type Plan = ReturnType<typeof planTransform>;
  const EVENT = 'stories.permission_level:TRANSFORM_DEFAULT';
  /** Story id -> the visibility the API reads from the imported row. */
  const audiences = (plan: Plan): Record<string, string> =>
    Object.fromEntries(
      plan.canonical.stories.map((s) => [
        String(s.id),
        storyVisibilityFromPhysical(s.privacy_level, s.is_restricted === 1),
      ])
    );
  const audienceWarnings = (plan: Plan): string[] =>
    plan.warnings
      .filter((w) => w.code === 'audience_defaulted')
      .map((w) => w.table + '#' + w.id);

  it.each([
    ['NULL', null],
    ['9', '9'],
    ['-1', '-1'],
    ['3', '3'],
  ] as const)(
    'imports permission_level %s as editors, with a warning',
    (_label, permissionLevel) => {
      const plan = run({
        stories: [{ ...story('50', '1'), permission_level: permissionLevel }],
      });
      expect(audiences(plan)).toEqual({ '50': 'editors' });
      expect(plan.manual).toEqual([]);
      expect(audienceWarnings(plan)).toEqual(['stories#50']);
      expect(plan.events[EVENT]).toBe(1);
    }
  );

  it('never makes such a story public or community', () => {
    const plan = run({
      stories: [
        { ...story('50', '1'), permission_level: null },
        { ...story('51', '1'), permission_level: '9' },
        { ...story('52', '2'), permission_level: null },
      ],
    });
    for (const row of plan.canonical.stories) {
      expect(row.privacy_level).not.toBe('public');
      expect(row.privacy_level).not.toBe('members_only');
    }
    expect(audiences(plan)).toEqual({
      '50': 'editors',
      '51': 'editors',
      '52': 'editors',
    });
  });

  const speakerOfAnotherCommunity: SourceRow = {
    id: '20',
    name: 'Speaker 20',
    community_id: '2',
    birthdate: null,
    birthplace_id: null,
    speaker_community: null,
    created_at: STAMP,
    updated_at: STAMP,
  };

  it.each([
    ['a bad created_at', { created_at: 'yesterday' }, 'timestamp_invalid'],
    [
      'an over-long description',
      { desc: '<p>' + 'a'.repeat(60000) + '</p>' },
      'description_exceeds_max_length',
    ],
    [
      'a reference to a row that stopped the run',
      { interviewer_id: '21' },
      'reference_excluded',
    ],
  ] as const)(
    'keeps a story MANUAL for %s, without the warning',
    (_reason, extra, code) => {
      const plan = run({
        speakers: [
          speakerOfAnotherCommunity,
          {
            ...speakerOfAnotherCommunity,
            id: '21',
            community_id: '1',
            created_at: 'yesterday',
          },
        ],
        stories: [{ ...story('50', '1'), permission_level: null, ...extra }],
      });
      expect(plan.canonical.stories).toEqual([]);
      expect(plan.manual).toContainEqual({
        table: 'stories',
        id: '50',
        code,
      });
      expect(audienceWarnings(plan)).toEqual([]);
      expect(plan.events[EVENT]).toBeUndefined();
    }
  );

  it.each([
    [
      'a bad date_interviewed',
      { date_interviewed: '2019-02-30 00:00:00' },
      'date_interviewed_invalid',
    ],
    [
      'an interviewer of another community',
      { interviewer_id: '20' },
      'cross_community_reference',
    ],
  ] as const)(
    'imports a story a rule repaired (%s) as editors, with the warning',
    (_reason, extra, code) => {
      const plan = run({
        speakers: [speakerOfAnotherCommunity],
        stories: [{ ...story('50', '1'), permission_level: null, ...extra }],
      });
      expect(plan.manual).toEqual([]);
      expect(audiences(plan)).toEqual({ '50': 'editors' });
      expect(audienceWarnings(plan)).toEqual(['stories#50']);
      expect(plan.events[EVENT]).toBe(1);
      expect(plan.repairs.map((r) => r.code)).toContain(code);
    }
  );

  it('keeps permission_level 0, 1 and 2 as they are, without the warning', () => {
    const plan = run({
      stories: [
        story('50', '1'),
        { ...story('51', '1'), permission_level: '1' },
        { ...story('52', '1'), permission_level: '2' },
      ],
    });
    expect(audiences(plan)).toEqual({
      '50': 'public',
      '51': 'community',
      '52': 'editors',
    });
    expect(audienceWarnings(plan)).toEqual([]);
    expect(plan.events[EVENT]).toBeUndefined();
  });

  it('archives an unknown original value; a NULL one has nothing to archive', () => {
    const plan = run({
      stories: [
        { ...story('50', '1'), permission_level: null },
        { ...story('51', '1'), permission_level: '9' },
      ],
    });
    expect(plan.archivedFields.filter((f) => f.table === 'stories')).toEqual([
      {
        table: 'stories',
        id: '51',
        column: 'permission_level',
        disposition: 'ARCHIVE',
        value: '9',
      },
    ]);
  });
});

describe('media reachability', () => {
  const blob = (id: string) => ({
    id,
    key: 'k' + id,
    byteSize: '1',
    sha256: 'x',
    disposition: 'captured',
  });
  const DEFAULT_ATTACHMENT_NAME: Record<string, string> = {
    Media: 'media',
    User: 'photo',
    Place: 'photo',
    Speaker: 'photo',
    Community: 'display_image',
    Theme: 'static_map',
    'ActiveStorage::VariantRecord': 'image',
    'ActiveStorage::Blob': 'preview_image',
  };
  const att = (
    id: string,
    type: string,
    recordId: string,
    blobId: string,
    name = DEFAULT_ATTACHMENT_NAME[type] ?? 'file'
  ): SourceRow => ({
    id,
    record_type: type,
    record_id: recordId,
    blob_id: blobId,
    name,
  });
  const make = () => {
    const bundle = bundleOf({
      communities: [community('1', 'one'), community('2', 'two')],
      stories: [story('50', '1'), story('51', '2')],
      media: [
        { id: '1', story_id: '50' },
        { id: '2', story_id: '51' },
      ],
      active_storage_blobs: [],
      active_storage_attachments: [
        att('1', 'Media', '1', '100'),
        att('2', 'Media', '2', '200'),
        att('3', 'ActiveStorage::Blob', '100', '101', 'preview_image'),
        att('4', 'ActiveStorage::VariantRecord', '1', '102', 'image'),
      ],
      active_storage_variant_records: [{ id: '1', blob_id: '101' }],
    });
    (bundle.manifest as unknown as { blobs: unknown[] }).blobs = [
      blob('100'),
      blob('101'),
      blob('102'),
      blob('200'),
    ];
    return bundle;
  };

  it('scoped run: blobs follow the transform selection, derived chains included', () => {
    const plan = planTransform(make(), { communities: ['one'] });
    const status = Object.fromEntries(
      plan.pendingMedia.blobs.map((b) => [b.id, b.status])
    );
    expect(status).toEqual({
      '100': 'pending_media_slice',
      '101': 'pending_media_slice',
      '102': 'pending_media_slice',
      '200': 'not_selected',
    });
    expect(
      plan.pendingMedia.blobs.every((b) => b.bundleDisposition === 'captured')
    ).toBe(true);
    const attachments = Object.fromEntries(
      plan.pendingMedia.attachments.map((a) => [a.id, a.status])
    );
    expect(attachments).toEqual({
      '1': 'pending_media_slice',
      '2': 'not_selected',
      '3': 'pending_media_slice',
      '4': 'pending_media_slice',
    });
    expect(plan.manual).toEqual([]);
  });

  it('full run: every captured blob stays pending and chains are attributed', () => {
    const plan = planTransform(make());
    expect(
      plan.pendingMedia.blobs.every((b) => b.status === 'pending_media_slice')
    ).toBe(true);
    expect(plan.manual).toEqual([]);
  });
});

describe('media bytes not captured', () => {
  const bundle = () => {
    const b = bundleOf(
      {
        communities: [community('1', 'one')],
        users: [user('10', '1'), user('12', null)],
        stories: [story('50', '1')],
        media: [{ id: '1', story_id: '50' }],
        active_storage_attachments: [
          {
            id: '1',
            record_type: 'Media',
            record_id: '1',
            blob_id: '100',
            name: 'media',
          },
          {
            id: '2',
            record_type: 'User',
            record_id: '12',
            blob_id: '200',
            name: 'photo',
          },
        ],
      },
      { complete: false, captured: [{ id: '1', slug: 'one' }] }
    );
    (b.manifest as unknown as { blobs: unknown[] }).blobs = [
      {
        id: '100',
        key: 'k',
        byteSize: '1',
        sha256: 'x',
        disposition: 'captured',
      },
      {
        id: '200',
        key: 'k2',
        byteSize: '1',
        sha256: null,
        disposition: 'not_selected',
      },
    ];
    return b;
  };

  it('is MANUAL for a selected system-user attachment whose blob was not captured', () => {
    const plan = planTransform(bundle(), {
      communities: ['one'],
      includeSystemUsers: true,
    });
    expect(plan.manual).toContainEqual({
      table: 'active_storage_attachments',
      id: '2',
      code: 'media_bytes_not_captured',
    });
    const statuses = Object.fromEntries(
      plan.pendingMedia.attachments.map((a) => [a.id, a.status])
    );
    expect(statuses).toEqual({ '1': 'pending_media_slice' });
  });

  it('is MANUAL, never archived, for a photo of a person of no community whose bytes were not captured', () => {
    const b = bundle();
    const rows = b.rows.bind(b);
    b.rows = (table: string) =>
      table === 'users'
        ? [
            user('10', '1'),
            user('12', null, { role: '2', super_admin: 'false' }),
          ]
        : rows(table);
    const plan = planTransform(b, {
      communities: ['one'],
      includeSystemUsers: true,
    });
    expect(plan.manual).toEqual([
      {
        table: 'active_storage_attachments',
        id: '2',
        code: 'media_bytes_not_captured',
      },
    ]);
    // the account is left out by the rule; its file is not claimed
    expect(plan.repairs.map((r) => r.table + '#' + r.id)).toEqual(['users#12']);
    expect(plan.pendingMedia.archivedAttachments).toEqual([]);
  });

  it('stays not_selected without --include-system-users', () => {
    const plan = planTransform(bundle(), { communities: ['one'] });
    expect(plan.manual).toEqual([]);
    expect(
      plan.pendingMedia.attachments.find((a) => a.id === '2')?.status
    ).toBe('not_selected');
  });
});

describe('unknown attachment roles', () => {
  it('are archived by a rule and never promised to the media stage', () => {
    const b = bundleOf({
      communities: [community('1', 'one')],
      active_storage_attachments: [
        {
          id: '1',
          record_type: 'Community',
          record_id: '1',
          blob_id: '100',
          name: 'logo',
        },
      ],
    });
    (b.manifest as unknown as { blobs: unknown[] }).blobs = [
      {
        id: '100',
        key: 'k',
        byteSize: '1',
        sha256: 'x',
        disposition: 'captured',
      },
    ];
    const plan = planTransform(b);
    expect(plan.manual).toEqual([]);
    expect(plan.repairs.map((r) => [r.table, r.id, r.code, r.action])).toEqual([
      [
        'active_storage_attachments',
        '1',
        'attachment_role_unknown',
        'archived',
      ],
    ]);
    expect(plan.pendingMedia.attachments).toEqual([]);
    expect(plan.pendingMedia.archivedAttachments).toEqual([
      { id: '1', blobId: '100' },
    ]);
    // The bytes are still written: the blob stays pending for the archive.
    expect(plan.pendingMedia.blobs[0]?.status).toBe('pending_media_slice');
  });
});

describe('archive keys for tables without an id column', () => {
  it('keys unregistered-column archives by the natural key / ordinal', () => {
    const b = bundleOf({
      schema_migrations: [
        { version: '20240101', extra: 'a' },
        { version: '20240102', extra: 'b' },
      ],
      ar_internal_metadata: [
        { key: 'environment', extra: 'c' },
        { key: 'schema_sha1', extra: 'd' },
      ],
    });
    (b.manifest as unknown as { tables: unknown }).tables = {
      schema_migrations: {
        rowCount: 2,
        columns: [{ columnName: 'version' }, { columnName: 'extra' }],
      },
      ar_internal_metadata: {
        rowCount: 2,
        columns: [{ columnName: 'key' }, { columnName: 'extra' }],
      },
    };
    const plan = planTransform(b);
    const fields = plan.archivedFields.filter((f) => f.column === 'extra');
    expect(
      fields.map((f) => f.table + '#' + f.id + '=' + f.value).sort()
    ).toEqual([
      'ar_internal_metadata#environment=c',
      'ar_internal_metadata#schema_sha1=d',
      'schema_migrations#20240101=a',
      'schema_migrations#20240102=b',
    ]);
  });
});

describe('community selector resolution', () => {
  const tables: Tables = {
    communities: [
      community('5', 'alpha'),
      community('7', '5'),
      community('8', 'dup'),
      community('9', 'dup'),
    ],
  };
  it('an existing numeric id wins over another community slug', () => {
    const plan = planTransform(bundleOf(tables), { communities: ['5'] });
    expect(plan.canonical.communities.map((c) => c.id)).toEqual([5]);
  });
  it('falls back to the slug when no community has that id', () => {
    const plan = planTransform(bundleOf(tables), { communities: ['alpha'] });
    expect(plan.canonical.communities.map((c) => c.id)).toEqual([5]);
  });
  it('rejects an ambiguous slug', () => {
    expect(() =>
      planTransform(bundleOf(tables), { communities: ['dup'] })
    ).toThrow(/ambiguous/);
  });
});

describe('media of a non-imported owner', () => {
  it('is excluded_dependency, never pending_media_slice', () => {
    const bad = { ...story('51', '1'), created_at: 'not a timestamp' };
    const b = bundleOf({
      communities: [community('1', 'one')],
      stories: [story('50', '1'), bad],
      media: [
        { id: '1', story_id: '50' },
        { id: '2', story_id: '51' },
      ],
      active_storage_attachments: [
        {
          id: '1',
          record_type: 'Media',
          record_id: '1',
          blob_id: '100',
          name: 'media',
        },
        {
          id: '2',
          record_type: 'Media',
          record_id: '2',
          blob_id: '101',
          name: 'media',
        },
      ],
    });
    (b.manifest as unknown as { blobs: unknown[] }).blobs = ['100', '101'].map(
      (id) => ({
        id,
        key: 'k' + id,
        byteSize: '1',
        sha256: 'x',
        disposition: 'captured',
      })
    );
    const plan = planTransform(b);
    expect(
      Object.fromEntries(
        plan.pendingMedia.attachments.map((a) => [a.id, a.status])
      )
    ).toEqual({ '1': 'pending_media_slice' });
    expect(plan.manual).toEqual(
      expect.arrayContaining([
        {
          table: 'active_storage_attachments',
          id: '2',
          code: 'media_owner_not_imported',
        },
        { table: 'media', id: '2', code: 'media_owner_not_imported' },
      ])
    );
    expect(plan.statusCounts.media?.excluded_dependency).toBe(1);
    expect(plan.statusCounts.media?.pending_media_slice).toBe(1);
  });
});

describe('unknown tables', () => {
  it('keys custom rows by ordinal so repeated key columns do not collide', () => {
    const plan = planTransform(
      bundleOf({
        custom_settings: [
          { key: 'theme', value: 'a' },
          { key: 'theme', value: 'b' },
        ],
      })
    );
    const ids = plan.archivedRows
      .filter((r) => r.table === 'custom_settings')
      .map((r) => r.id);
    expect(ids).toEqual(['1', '2']);
    expect(plan.statusCounts.custom_settings?.archived).toBe(2);
  });
});

describe('sequence floors', () => {
  it('records max source ids including rows left out of the canonical set', () => {
    const plan = planTransform(
      bundleOf({
        communities: [community('1', 'one'), community('7', 'seven')],
        users: [user('10', '1')],
        stories: [story('50', '1'), story('60', '7')],
      }),
      { communities: ['one'] }
    );
    expect(plan.sequenceFloors.communities).toBe(7);
    expect(plan.sequenceFloors.stories).toBe(60);
    expect(plan.sequenceFloors.users).toBe(10);
  });
});

describe('slugless private communities', () => {
  const slugless = (
    id: string,
    name: string | null,
    extra: Partial<SourceRow> = {}
  ): SourceRow => ({
    ...community(id, ''),
    name,
    slug: null,
    public: 'false',
    ...extra,
  });
  type Plan = ReturnType<typeof planTransform>;
  const slugs = (plan: Plan): Record<string, unknown> =>
    Object.fromEntries(
      plan.canonical.communities.map((c) => [String(c.id), c.slug])
    );
  const run = (
    communities: SourceRow[],
    options?: Parameters<typeof planTransform>[1]
  ): Plan => planTransform(bundleOf({ communities }), options);
  const missing = (id: string) => ({
    table: 'communities',
    id,
    code: 'slug_missing',
  });

  it('generates a slug from the name and records it without values', () => {
    const plan = run([slugless('1', '  Río Verde_do  Norte! ')]);
    expect(slugs(plan)).toEqual({ '1': 'rio-verde-do-norte' });
    expect(plan.manual).toEqual([]);
    expect(plan.warnings).toContainEqual({
      code: 'slug_generated',
      table: 'communities',
      id: '1',
    });
    expect(plan.events['communities.slug:TRANSFORM_DEFAULT']).toBe(1);
    expect(JSON.stringify([plan.warnings, plan.events])).not.toMatch(/verde/i);
  });

  it('treats a blank slug like NULL and archives the original value', () => {
    const plan = run([slugless('1', 'Rio Verde', { slug: '  ' })]);
    expect(slugs(plan)).toEqual({ '1': 'rio-verde' });
    expect(plan.archivedFields).toContainEqual({
      table: 'communities',
      id: '1',
      column: 'slug',
      disposition: 'ARCHIVE',
      value: '  ',
    });
  });

  it('never displaces a real slug, even one listed later or rejected', () => {
    const plan = run([
      slugless('1', 'Rio Verde'),
      community('2', 'rio-verde'),
      { ...community('3', 'rio-verde-1'), name: null },
    ]);
    expect(slugs(plan)).toEqual({ '1': 'rio-verde-2', '2': 'rio-verde' });
  });

  it('suffixes same-named slugless communities in id order', () => {
    const plan = run([slugless('2', 'Rio Verde'), slugless('1', 'Rio Verde')]);
    expect(slugs(plan)).toEqual({ '1': 'rio-verde', '2': 'rio-verde-1' });
  });

  it('never generates a reserved slug through a collision suffix', () => {
    const plan = run([
      slugless('1', 'Deprovisioned'),
      slugless('2', 'Deprovisioned'),
    ]);
    expect(slugs(plan)).toEqual({
      '1': 'community-deprovisioned',
      '2': 'community-deprovisioned-1',
    });
  });

  it('gives a scoped run the same slug as a full run', () => {
    const communities = [
      slugless('1', 'Rio Verde'),
      slugless('2', 'Rio Verde'),
      community('3', 'rio-verde-1'),
    ];
    const full = run(communities);
    const scoped = run(communities, { communities: ['2'] });
    expect(slugs(scoped)).toEqual({ '2': 'rio-verde-2' });
    expect(scoped.canonical.communities[0]).toEqual(
      full.canonical.communities.find((c) => c.id === 2)
    );
  });

  it.each([
    ['public', slugless('1', 'Rio Verde', { public: 'true' })],
    ['unknown visibility', slugless('1', 'Rio Verde', { public: null })],
    ['name without ASCII letters', slugless('1', 'Северная Река')],
    ['punctuation-only name', slugless('1', '!!!')],
  ])('keeps slug_missing: %s', (_label, row) => {
    const plan = run([row]);
    expect(plan.canonical.communities).toEqual([]);
    expect(plan.manual).toEqual([missing('1')]);
    expect(plan.warnings.map((w) => w.code)).not.toContain('slug_generated');
  });

  it('satisfies the runtime slug rules for short, reserved and long names', () => {
    const long = 'a'.repeat(49) + ' bcd';
    const plan = run([
      slugless('1', 'Ab'),
      slugless('2', 'Deprovisioned 7'),
      slugless('3', long),
      slugless('4', long),
    ]);
    expect(slugs(plan)).toEqual({
      '1': 'community-ab',
      '2': 'community-deprovisioned-7',
      '3': 'a'.repeat(49),
      '4': 'a'.repeat(48) + '-1',
    });
    for (const slug of Object.values(slugs(plan))) {
      expect(createCommunitySchema.shape.slug.safeParse(slug).success).toBe(
        true
      );
    }
  });

  it('keeps the community child rows', () => {
    const child = {
      id: '5',
      community_id: '1',
      created_at: STAMP,
      updated_at: STAMP,
    };
    const plan = planTransform(
      bundleOf({
        communities: [slugless('1', 'Rio Verde')],
        users: [user('10', '1')],
        stories: [story('50', '1')],
        places: [{ ...child, name: 'P' }],
        speakers: [
          { ...child, name: 'S', birthdate: null, birthplace_id: null },
        ],
      })
    );
    expect(plan.manual).toEqual([]);
    for (const table of ['users', 'stories', 'places', 'speakers'] as const) {
      expect(plan.canonical[table]).toHaveLength(1);
    }
  });
});

describe('optional references to deleted rows', () => {
  const place = (id: string, communityId: string): SourceRow => ({
    id,
    name: 'Place ' + id,
    description: null,
    community_id: communityId,
    lat: null,
    long: null,
    type_of_place: null,
    region: null,
    created_at: STAMP,
    updated_at: STAMP,
  });
  const speaker = (
    id: string,
    communityId: string,
    birthplaceId: string | null = null
  ): SourceRow => ({
    id,
    name: 'Speaker ' + id,
    community_id: communityId,
    birthdate: null,
    birthplace_id: birthplaceId,
    speaker_community: null,
    created_at: STAMP,
    updated_at: STAMP,
  });
  const communities = [community('1', 'one'), community('2', 'two')];
  const run = (tables: Tables) =>
    planTransform(bundleOf({ communities, ...tables }));
  const columns = (plan: ReturnType<typeof planTransform>, table: string) =>
    plan.archivedFields
      .filter((f) => f.table === table && f.column.endsWith('_id'))
      .map((f) => [f.id, f.column, f.disposition, f.value]);
  const cleared = (plan: ReturnType<typeof planTransform>) =>
    plan.warnings.filter((w) =>
      w.code.startsWith('optional_reference_missing:')
    );

  it('clears a missing speaker birthplace and keeps the speaker story link', () => {
    const plan = run({
      speakers: [speaker('20', '1', '999')],
      stories: [story('50', '1')],
      speaker_stories: [{ id: '1', story_id: '50', speaker_id: '20' }],
    });
    expect(plan.manual).toEqual([]);
    expect(plan.canonical.speakers).toMatchObject([
      { id: 20, birthplace_id: null },
    ]);
    expect(plan.canonical.story_speakers).toMatchObject([
      { story_id: 50, speaker_id: 20 },
    ]);
    expect(columns(plan, 'speakers')).toEqual([
      ['20', 'birthplace_id', 'ARCHIVE', '999'],
    ]);
    expect(cleared(plan)).toEqual([
      {
        code: 'optional_reference_missing:birthplace_id',
        table: 'speakers',
        id: '20',
      },
    ]);
    expect(plan.events['speakers.birthplace_id:reference_missing']).toBe(1);
  });

  it.each([
    ['interview_location_id', 'interviewer_id'],
    ['interviewer_id', 'interview_location_id'],
  ])('clears a missing story %s and keeps the other', (column, other) => {
    const plan = run({
      places: [place('30', '1')],
      speakers: [speaker('20', '1')],
      stories: [
        {
          ...story('50', '1'),
          interview_location_id: '30',
          interviewer_id: '20',
          [column]: '999',
        },
      ],
    });
    expect(plan.manual).toEqual([]);
    expect(plan.canonical.stories).toMatchObject([
      {
        id: 50,
        [column]: null,
        [other]: other === 'interviewer_id' ? 20 : 30,
      },
    ]);
    expect(columns(plan, 'stories')).toEqual([
      ['50', column, 'ARCHIVE', '999'],
    ]);
    expect(cleared(plan)).toHaveLength(1);
    expect(plan.events['stories.' + column + ':reference_missing']).toBe(1);
  });

  it('clears both missing story references, deterministically', () => {
    const tables: Tables = {
      stories: [
        {
          ...story('50', '1'),
          interview_location_id: '998',
          interviewer_id: '999',
        },
      ],
    };
    const plan = run(tables);
    expect(plan.manual).toEqual([]);
    expect(plan.canonical.stories).toMatchObject([
      { id: 50, interview_location_id: null, interviewer_id: null },
    ]);
    expect(columns(plan, 'stories')).toEqual([
      ['50', 'interview_location_id', 'ARCHIVE', '998'],
      ['50', 'interviewer_id', 'ARCHIVE', '999'],
    ]);
    expect(cleared(plan).map((w) => w.code)).toEqual([
      'optional_reference_missing:interview_location_id',
      'optional_reference_missing:interviewer_id',
    ]);
    expect(JSON.stringify(run(tables))).toBe(JSON.stringify(plan));
  });

  // Rows that still stop the run: a coordinate or a birth date a rule repairs
  // no longer rejects the row (transform-rules.test.ts).
  const badPlace: SourceRow = { ...place('31', '1'), created_at: 'yesterday' };
  const badSpeaker: SourceRow = {
    ...speaker('22', '1'),
    created_at: 'yesterday',
  };
  it('still rejects a reference to a rejected row, also next to a missing one', () => {
    const plan = run({
      places: [badPlace, place('32', '2')],
      speakers: [speaker('21', '2'), badSpeaker, speaker('23', '1', '31')],
      stories: [
        {
          ...story('50', '1'),
          interview_location_id: '999',
          interviewer_id: '22',
        },
        {
          ...story('51', '1'),
          interview_location_id: '31',
          interviewer_id: '999',
        },
      ],
    });
    expect(plan.canonical.stories).toEqual([]);
    expect(plan.manual).toEqual(
      expect.arrayContaining([
        { table: 'speakers', id: '23', code: 'reference_excluded' },
        { table: 'stories', id: '50', code: 'reference_excluded' },
        { table: 'stories', id: '51', code: 'reference_excluded' },
      ])
    );
    expect(plan.statusCounts.stories?.excluded_dependency).toBe(2);
    expect(plan.repairs).toEqual([]);
    // A rejected row is archived whole; nothing is recorded as cleared.
    expect(cleared(plan)).toEqual([]);
    expect(columns(plan, 'stories')).toEqual([]);
  });

  it('still rejects a reference to an existing row with an invalid id', () => {
    const plan = run({
      places: [place('0', '1')],
      speakers: [speaker('-1', '1'), speaker('20', '1', '0')],
      stories: [
        { ...story('50', '1'), interview_location_id: '0' },
        { ...story('51', '1'), interviewer_id: '-1' },
        { ...story('52', '1'), interviewer_id: '-2' },
      ],
    });
    expect(plan.manual).toEqual(
      expect.arrayContaining([
        { table: 'places', id: '0', code: 'invalid_id' },
        { table: 'speakers', id: '-1', code: 'invalid_id' },
        { table: 'speakers', id: '20', code: 'reference_excluded' },
        { table: 'stories', id: '50', code: 'reference_excluded' },
        { table: 'stories', id: '51', code: 'reference_excluded' },
      ])
    );
    // -2 is a malformed id: not surely absent, so it stays MANUAL.
    expect(plan.manual).toContainEqual({
      table: 'stories',
      id: '52',
      code: 'reference_invalid',
    });
    expect(plan.canonical.stories).toEqual([]);
    expect(cleared(plan)).toEqual([]);
  });
});
