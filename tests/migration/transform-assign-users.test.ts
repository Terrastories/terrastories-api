import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  SourceRow,
  VerifiedBundle,
} from '../../src/migration/v2/bundle-reader.js';
import {
  planTransform,
  type TransformOptions,
} from '../../src/migration/v2/plan.js';
import {
  parseUserAssignments,
  readUserAssignments,
  UserAssignmentError,
} from '../../src/migration/v2/user-assignments.js';

const BCRYPT = '$2b$10$' + 'abcdefghijklmnopqrstuu' + 'A'.repeat(31);
const STAMP = '2024-01-02 03:04:05';
const times = { created_at: STAMP, updated_at: STAMP };

const community = (id: string, extra: Partial<SourceRow> = {}): SourceRow => ({
  id,
  name: 'Community ' + id,
  slug: 'community-' + id,
  description: null,
  public: 'true',
  locale: 'en',
  country: null,
  beta: 'false',
  ...times,
  ...extra,
});

const user = (
  id: string,
  communityId: string | null,
  extra: Partial<SourceRow> = {}
): SourceRow => ({
  id,
  email: 'person' + id + '@example.test',
  username: 'person' + id,
  name: 'Person ' + id,
  role: '1',
  super_admin: 'false',
  community_id: communityId,
  encrypted_password: BCRYPT,
  ...times,
  ...extra,
});

interface Extra {
  users?: SourceRow[];
  communities?: SourceRow[];
  photoCaptured?: boolean;
}

/** User 20 has no community and a profile photo; user 21 is not on any list. */
function bundle(extra: Extra = {}): VerifiedBundle {
  const tables: Record<string, SourceRow[]> = {
    communities: extra.communities ?? [community('1'), community('2')],
    users: [
      user('10', '1'),
      user('11', '2'),
      user('12', null, { role: '100', super_admin: 'true' }),
      user('20', null),
      user('21', null),
      ...(extra.users ?? []),
    ],
    curriculums: [{ id: '1', user_id: '20' }],
    active_storage_attachments: [
      {
        id: '1',
        record_type: 'User',
        record_id: '20',
        blob_id: '100',
        name: 'photo',
      },
    ],
  };
  return {
    dir: '/nonexistent',
    manifestSha256: 'x',
    manifest: {
      complete: true,
      blobSelection: { mode: 'all', selectors: [], communities: [] },
      tables: {},
      blobs: [
        {
          id: '100',
          key: 'k',
          byteSize: '1',
          sha256: 'x',
          disposition:
            extra.photoCaptured === false ? 'not_selected' : 'captured',
        },
      ],
    },
    tableNames: Object.keys(tables).sort(),
    rows: (table: string) => tables[table] ?? [],
    close: () => undefined,
  } as unknown as VerifiedBundle;
}

const assign = (...pairs: Array<[string, string]>): TransformOptions => ({
  userAssignments: pairs.map(([userId, communityId]) => ({
    userId,
    communityId,
  })),
});

const userRow = (plan: ReturnType<typeof planTransform>, id: number) =>
  plan.canonical.users.find((row) => row.id === id);

describe('assignment list format', () => {
  it('reads ids, with LF or CRLF and an optional final newline', () => {
    const expected = [
      { userId: '20', communityId: '1' },
      { userId: '21', communityId: '2' },
    ];
    expect(parseUserAssignments('user_id,community_id\n20,1\n21,2')).toEqual(
      expected
    );
    expect(
      parseUserAssignments('user_id,community_id\r\n20,1\r\n21,2\r\n')
    ).toEqual(expected);
  });

  it('accepts ids that leave room for the next PostgreSQL integer id', () => {
    expect(
      parseUserAssignments('user_id,community_id\n2147483646,2147483646\n')
    ).toEqual([{ userId: '2147483646', communityId: '2147483646' }]);
  });

  it.each([
    ['', 'assignment_header_invalid'],
    ['20,1\n', 'assignment_header_invalid'],
    ['community_id,user_id\n1,20\n', 'assignment_header_invalid'],
    ['\ufeffuser_id,community_id\n20,1\n', 'assignment_header_invalid'],
    ['user_id,community_id\n', 'assignment_list_empty'],
    ...[
      '20',
      '20,',
      '20,1,2',
      '20, 1',
      '"20","1"',
      '020,1',
      '0,1',
      '-20,1',
      '20.0,1',
      '9999999999999999,1',
      '2147483647,1',
      '20,2147483647',
      'secret-name,1',
      '# secret-name',
      '',
    ].map((line) => [
      'user_id,community_id\n' + line + '\n21,1\n',
      'line 2 assignment_line_invalid',
    ]),
  ])('refuses %j', (text, code) => {
    let error: unknown;
    try {
      parseUserAssignments(text);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UserAssignmentError);
    expect((error as Error).message).toContain(code);
    expect((error as Error).message).not.toContain('secret-name');
  });

  it('hashes the exact file bytes and never repeats an unreadable path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'assign-users-'));
    const path = join(dir, 'list.csv');
    const text = 'user_id,community_id\r\n20,1\r\n';
    await writeFile(path, text);
    expect(await readUserAssignments(path)).toEqual({
      sha256: createHash('sha256').update(text).digest('hex'),
      assignments: [{ userId: '20', communityId: '1' }],
    });
    const missing = await readUserAssignments(join(dir, 'secret-name')).catch(
      (caught: unknown) => caught as Error
    );
    expect(missing).toBeInstanceOf(UserAssignmentError);
    expect((missing as Error).message).toContain('assignment_file_unreadable');
    expect((missing as Error).message).not.toContain('secret-name');
  });
});

describe('assignment list against the source', () => {
  it.each<[string, Array<[string, string]>, string]>([
    [
      'a duplicate user',
      [
        ['20', '1'],
        ['20', '2'],
      ],
      'users#20 assignment_duplicate_user',
    ],
    ['an unknown user', [['99', '1']], 'users#99 assignment_unknown_user'],
    [
      'a user with a community',
      [['10', '2']],
      'users#10 assignment_user_has_community',
    ],
    ['a super_admin', [['12', '1']], 'users#12 assignment_super_admin'],
    [
      'role 100 without the flag',
      [['30', '1']],
      'users#30 assignment_super_admin',
    ],
    [
      'the flag without role 100',
      [['31', '1']],
      'users#31 assignment_super_admin',
    ],
    [
      'an unknown community',
      [['20', '77']],
      'users#20 assignment_unknown_community communities#77',
    ],
  ])('refuses %s, in full and scoped runs', (_name, pairs, line) => {
    const source = bundle({
      users: [
        user('30', null, { role: '100' }),
        user('31', null, { super_admin: 'true' }),
      ],
    });
    for (const extra of [
      {},
      { communities: ['1'] },
      { includeSystemUsers: true },
    ]) {
      let error: unknown;
      try {
        planTransform(source, { ...assign(...pairs), ...extra });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(UserAssignmentError);
      expect((error as Error).message.split('\n')).toContain('  ' + line);
      expect((error as Error).message).not.toMatch(/person|example/i);
    }
  });

  it('reports every problem at once', () => {
    expect(() =>
      planTransform(bundle(), assign(['99', '77'], ['10', '1']))
    ).toThrow(/3 problem[^]*users#99[^]*communities#77[^]*users#10/);
  });
});

describe('assigned users', () => {
  it('imports the user with the V1 role and password in the assigned community', () => {
    const plan = planTransform(bundle(), assign(['20', '2']));
    const native = userRow(plan, 11)!;
    expect(userRow(plan, 20)).toEqual({
      ...native,
      id: 20,
      email: 'person20@example.test',
      email_normalized: 'person20@example.test',
      username: 'person20',
      username_normalized: 'person20',
      display_name: 'Person 20',
      password_hash: expect.any(String),
      role: 'editor',
      community_id: 2,
    });
    expect(plan.userAssignments).toEqual([
      { userId: '20', communityId: '2', status: 'imported' },
    ]);
    // the source evidence keeps the empty community
    expect(
      plan.archivedRows.filter((r) => r.table === 'users' && r.id === '20')
    ).toEqual([
      {
        table: 'users',
        id: '20',
        reason: 'community_assigned_by_owner',
        row: user('20', null),
      },
    ]);
  });

  it('leaves users who are not on the list as they were', () => {
    const before = planTransform(bundle());
    const after = planTransform(bundle(), assign(['20', '2']));
    // The photo of user 20 follows the account, so it differs too.
    const notTheirs = (r: { id: string | null; table?: string }) =>
      r.id !== '20' && r.table !== 'active_storage_attachments';
    const other = (plan: ReturnType<typeof planTransform>) => ({
      manual: plan.manual.filter((m) => m.id !== '20'),
      users: plan.canonical.users.filter((u) => u.id !== 20),
      rows: plan.archivedRows.filter(notTheirs),
      warnings: plan.warnings.filter(notTheirs),
      repairs: plan.repairs.filter(notTheirs),
    });
    expect(other(after)).toEqual(other(before));
    // A user without a community whom the owner does not assign is archived
    // by a rule (transform-rules.test.ts), not left MANUAL.
    expect(after.manual).toEqual([]);
    expect(after.repairs).toEqual([
      {
        table: 'users',
        id: '21',
        code: 'null_community_user',
        action: 'archived',
        field: null,
        communityId: null,
        counted: true,
      },
    ]);
  });

  it('gives the profile photo to the assigned community', () => {
    const before = planTransform(bundle());
    expect(before.pendingMedia.attachments).toEqual([]);
    expect(before.pendingMedia.archivedAttachments).toEqual([
      { id: '1', blobId: '100' },
    ]);
    const plan = planTransform(bundle(), assign(['20', '2']));
    expect(plan.pendingMedia.attachments).toMatchObject([
      { id: '1', communityId: 2, status: 'pending_media_slice' },
    ]);
  });

  it('is MANUAL when a scoped capture does not have the photo', () => {
    const plan = planTransform(bundle({ photoCaptured: false }), {
      ...assign(['20', '2']),
      communities: ['2'],
    });
    expect(plan.manual).toEqual([
      {
        table: 'active_storage_attachments',
        id: '1',
        code: 'media_bytes_not_captured',
      },
    ]);
  });

  it.each<[string, Partial<SourceRow>, string]>([
    ['missing flag', { super_admin: null }, 'super_admin_invalid'],
    ['timestamp', { created_at: 'yesterday' }, 'timestamp_invalid'],
  ])('still checks the %s', (_name, extra, code) => {
    const plan = planTransform(
      bundle({ users: [user('30', null, extra)] }),
      assign(['30', '2'])
    );
    expect(userRow(plan, 30)).toBeUndefined();
    expect(plan.manual).toContainEqual({ table: 'users', id: '30', code });
    expect(plan.userAssignments).toEqual([
      { userId: '30', communityId: '2', status: 'manual' },
    ]);
    expect(
      plan.archivedRows.filter((r) => r.id === '30').map((r) => r.reason)
    ).toEqual([code]);
  });

  // The rules of transform-rules.test.ts apply to an assigned user like to any
  // other: nobody wins a collision, and an account V2 cannot sign in is inactive.
  it.each<[string, Partial<SourceRow>, string, Record<string, unknown>]>([
    [
      'email',
      { email: 'PERSON11@example.test' },
      'email_collision',
      { email: null, email_normalized: null, is_active: 1 },
    ],
    [
      'username',
      { username: 'Person11' },
      'username_collision',
      { username: null, username_normalized: null, is_active: 1 },
    ],
    [
      'username equal to an email',
      { username: 'person11@example.test' },
      'identifier_cross_kind_collision',
      { username: null, username_normalized: null, is_active: 1 },
    ],
    [
      'hash',
      { encrypted_password: 'broken' },
      'password_hash_malformed',
      { is_active: 0, password_verifier: null },
    ],
    [
      'unknown role',
      { role: '7' },
      'role_unknown',
      { role: 'viewer', is_active: 0 },
    ],
    [
      'missing role',
      { role: null },
      'role_missing',
      { role: 'viewer', is_active: 0 },
    ],
  ])('applies the rules to the %s', (_name, extra, code, expected) => {
    const plan = planTransform(
      bundle({ users: [user('30', null, extra)] }),
      assign(['30', '2'])
    );
    expect(userRow(plan, 30)).toMatchObject({ community_id: 2, ...expected });
    expect(plan.manual).toEqual([]);
    expect(plan.userAssignments).toEqual([
      { userId: '30', communityId: '2', status: 'imported' },
    ]);
    expect(plan.repairs.find((r) => r.id === '30')).toMatchObject({ code });
  });

  // person 11 already belongs to community 2 and is imported without the list
  it.each<
    [
      string,
      Partial<SourceRow>,
      Partial<SourceRow>,
      number,
      string,
      string,
      string,
    ]
  >([
    [
      'email',
      { email: 'PERSON11@example.test' },
      {},
      11,
      'email',
      'username',
      'person11',
    ],
    [
      'username',
      { username: 'Person11' },
      {},
      11,
      'username',
      'email',
      'person11@example.test',
    ],
    [
      'email that is the existing username',
      { email: 'shared@example.test' },
      { username: 'shared@example.test' },
      40,
      'username',
      'email',
      'person40@example.test',
    ],
    [
      'username that is the existing email',
      { username: 'person11@example.test' },
      {},
      11,
      'email',
      'username',
      'person11',
    ],
  ])(
    'collision by %s: the existing user loses the disputed identifier',
    (_n, mine, other, existing, lost, kept, value) => {
      const source = bundle({
        users: [
          user('30', null, mine),
          user('40', '2', { email: 'person40@example.test', ...other }),
        ],
      });
      expect(userRow(planTransform(source), existing)).toBeDefined();
      const plan = planTransform(source, assign(['30', '2']));
      expect(plan.manual).toEqual([]);
      // The existing account stays; only the identifier that is disputed goes.
      expect(userRow(plan, existing)).toMatchObject({
        [lost]: null,
        [kept]: value,
        is_active: 1,
      });
      expect(plan.repairs.find((r) => r.id === String(existing))).toMatchObject(
        { field: lost }
      );
    }
  );

  it('refuses a user of a deleted community, who stays community_missing', () => {
    const source = bundle({ users: [user('30', '77')] });
    expect(planTransform(source).manual).toContainEqual({
      table: 'users',
      id: '30',
      code: 'community_missing',
    });
    expect(() => planTransform(source, assign(['30', '2']))).toThrow(
      /users#30 assignment_user_has_community/
    );
  });

  it('allows the same email in a different community', () => {
    const plan = planTransform(
      bundle({
        users: [user('30', null, { email: 'person11@example.test' })],
      }),
      assign(['30', '1'])
    );
    expect(userRow(plan, 30)).toMatchObject({ community_id: 1 });
    expect(userRow(plan, 11)).toBeDefined();
  });

  it('scoped run: imports into a selected community', () => {
    const plan = planTransform(bundle(), {
      ...assign(['20', '2']),
      communities: ['2'],
    });
    expect(plan.canonical.users.map((u) => u.id)).toEqual([11, 20]);
    expect(plan.manual).toEqual([]);
    expect(plan.statusCounts.curriculums?.archived).toBe(1);
    expect(plan.pendingMedia.blobs[0]?.status).toBe('pending_media_slice');
  });

  it('scoped run: not_selected, with a warning, for another community', () => {
    const plan = planTransform(bundle(), {
      ...assign(['20', '2']),
      communities: ['1'],
    });
    expect(plan.canonical.users.map((u) => u.id)).toEqual([10]);
    expect(plan.manual).toEqual([]);
    expect(plan.userAssignments).toEqual([
      { userId: '20', communityId: '2', status: 'not_selected' },
    ]);
    expect(plan.warnings.filter((w) => w.id === '20')).toEqual([
      { code: 'assigned_community_not_selected', table: 'users', id: '20' },
    ]);
    expect(plan.pendingMedia.attachments[0]?.status).toBe('not_selected');
    expect(plan.statusCounts.curriculums?.not_selected).toBe(1);
  });

  it('is excluded, never dropped, when the community cannot be imported', () => {
    const plan = planTransform(
      bundle({ communities: [community('1'), community('2', { name: null })] }),
      assign(['20', '2'])
    );
    expect(userRow(plan, 20)).toBeUndefined();
    expect(plan.manual).toContainEqual({
      table: 'users',
      id: '20',
      code: 'community_excluded',
    });
    expect(plan.manual).toContainEqual({
      table: 'active_storage_attachments',
      id: '1',
      code: 'community_excluded',
    });
    expect(plan.userAssignments?.[0]?.status).toBe('excluded_dependency');
  });

  it('is deterministic, whatever the order of the list', () => {
    const one = planTransform(bundle(), assign(['20', '2'], ['21', '1']));
    const two = planTransform(bundle(), assign(['21', '1'], ['20', '2']));
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
  });

  it('adds nothing to the plan without a list', () => {
    expect(planTransform(bundle())).not.toHaveProperty('userAssignments');
  });
});
