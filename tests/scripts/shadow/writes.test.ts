/** The writes check (#433): synthetic snapshots and pages. */
import { describe, expect, it } from 'vitest';
import { LayoutError } from '../../../scripts/shadow/v1-pages.js';
import { pageToken, V1Form } from '../../../scripts/shadow/v1-forms.js';
import {
  attemptOn,
  compareWrites,
  COMPARED_TABLES,
  isVoid,
  NAME_PREFIX,
  notAsSent,
  seenChanges,
  summarize,
  type Action,
  type Input,
  type Row,
  type Seen,
  type Snapshot,
} from '../../../scripts/shadow/writes.js';
import {
  V1_TABLES,
  V2_ONLY_TABLES,
} from '../../../scripts/shadow/sandbox/tables.js';

const START = 1000;

const place = (id: number, more: Row = {}): Row => ({
  id,
  name: 'ZZSECRET ' + id,
  region: 'ZZSECRET',
  community_id: 10,
  updated_at: 1,
  ...more,
});
const story = (id: number, more: Row = {}): Row => ({
  id,
  title: 'ZZSECRET ' + id,
  community_id: 10,
  updated_at: 1,
  ...more,
});
const snapshot = (tables: Record<string, Row[]> = {}): Snapshot => ({
  tables: {
    communities: [{ id: 10, name: 'ZZSECRET' }],
    places: [place(50), place(52)],
    stories: [story(30)],
    story_places: [{ id: 1, story_id: 30, place_id: 50, sort_order: 0 }],
    users: [
      { id: 21, role: 'member', password_hash: 'ZZSECRET', sign_in_count: 1 },
    ],
    sessions: [{ id: 1 }],
    ...tables,
  },
  leftOut: [],
});
const added = (id: number, more: Row = {}) =>
  place(id, {
    name: NAME_PREFIX + 'a',
    region: 'Norte',
    updated_at: START + id,
    ...more,
  });
const saw = (more: Partial<Seen> = {}): Seen => ({
  added: [],
  removed: [],
  changed: [],
  passwords: [],
  ...more,
});
const onBoth = (more?: Partial<Seen>) => ({ v1: saw(more), v2: saw(more) });
const create: Action = {
  name: 'create place a',
  v1: 'done',
  v2: 'done',
  rows: ['places new:a'],
  effect: 'added',
  seen: onBoth({ added: ['places new:a'] }),
};

/** Both sides created place "a", under different ids. */
const input = (
  v1: Record<string, Row[]> = {},
  v2: Record<string, Row[]> = {},
  actions: Action[] = [create]
): Input => {
  const places = (id: number) => ({
    places: [place(50), place(52), added(id)],
  });
  return {
    plan: { start: START, actions },
    v1: { before: snapshot(), after: snapshot({ ...places(90), ...v1 }) },
    v2: { before: snapshot(), after: snapshot({ ...places(77), ...v2 }) },
  };
};
const records = (value: Input) => compareWrites(value).records;

describe('the comparison of what writes left behind', () => {
  it('matches a new row by its alias, whatever its id and time', () => {
    const value = input(
      {
        story_places: [
          { id: 1, story_id: 30, place_id: 50, sort_order: 0 },
          { id: 2, story_id: 30, place_id: 90, sort_order: 1 },
        ],
      },
      {
        story_places: [
          { id: 1, story_id: 30, place_id: 50, sort_order: 0 },
          { id: 9, story_id: 30, place_id: 77, sort_order: 1 },
        ],
      }
    );
    const report = compareWrites(value);
    expect(report.records).toEqual([]);
    expect(report.compared.changed).toEqual({ v1: 2, v2: 2 });
    expect(isVoid(value, report)).toBe(false);
  });

  it('reports one wrong field as exactly that', () => {
    expect(
      records(
        input(
          {},
          { places: [place(50), place(52), added(77, { region: 'Sul' })] }
        )
      )
    ).toEqual([
      {
        kind: 'value',
        key: 'places new:a',
        column: 'region',
        v1: 'text of 5',
        v2: 'text of 3',
      },
    ]);
  });

  it('reports a changed row that no action is about', () => {
    const changed = [place(50), place(52, { region: 'Sul' })];
    expect(
      records(
        input(
          { places: [...changed, added(90)] },
          { places: [...changed, added(77)] }
        )
      )
    ).toEqual([
      { kind: 'unplanned', key: 'places 52', column: 'region', side: 'v1' },
      { kind: 'unplanned', key: 'places 52', column: 'region', side: 'v2' },
    ]);
  });

  it('reports a row that another action changed, also when a later one restores it', () => {
    const about = (name: string, own: string): Action => ({
      ...create,
      name,
      rows: [own],
      effect: 'changed',
      seen: onBoth({ changed: [own, 'users 21'] }),
    });
    const found = (name: string, side: 'v1' | 'v2') => ({
      kind: 'unplanned',
      key: name,
      column: 'users 21',
      side,
    });
    expect(
      records(
        input({}, {}, [
          create,
          about('edit place 50', 'places 50'),
          about('edit place 52', 'places 52'),
        ])
      )
    ).toEqual([
      found('edit place 50', 'v1'),
      found('edit place 52', 'v1'),
      found('edit place 50', 'v2'),
      found('edit place 52', 'v2'),
    ]);
  });

  it('reports a row that an action added and a later one removed again', () => {
    const createC: Action = {
      ...create,
      name: 'create place c',
      rows: ['places new:c'],
      seen: onBoth({ added: ['places new:c', 'places new:side'] }),
    };
    const deleteD: Action = {
      ...create,
      name: 'delete place d',
      rows: ['places new:d'],
      effect: 'removed',
      seen: onBoth({ removed: ['places new:d', 'places new:side'] }),
    };
    const end = {
      places: [place(50), place(52), added(90, { name: NAME_PREFIX + 'c' })],
    };
    // The row of the addition is there at the end; the removed one is not.
    expect(records(input(end, end, [createC, deleteD]))).toEqual([
      {
        kind: 'unplanned',
        key: 'create place c',
        column: 'places new:side',
        side: 'v1',
      },
      {
        kind: 'unplanned',
        key: 'delete place d',
        column: 'places new:side',
        side: 'v1',
      },
      {
        kind: 'unplanned',
        key: 'create place c',
        column: 'places new:side',
        side: 'v2',
      },
      {
        kind: 'unplanned',
        key: 'delete place d',
        column: 'places new:side',
        side: 'v2',
      },
    ]);
  });

  it('plans the rows that an action says may come with it, and their files', () => {
    const action: Action = {
      ...create,
      name: 'import place',
      rows: ['places new:a'],
      also: ['files new:csv'],
      seen: onBoth({
        added: [
          'places new:a',
          'files new:csv',
          'attachments (places new:a, place_photo, files new:photo)',
          'files new:photo',
        ],
      }),
    };
    const photo = 'attachments (places new:a, place_photo, files new:photo)';
    const named = { ...action, also: [...action.also!, photo] };
    expect(records(input({}, {}, [named]))).toEqual([]);
    // Without its name in the action, a new upload is not planned.
    expect(records(input({}, {}, [action]))).toEqual(
      (['v1', 'v2'] as const).flatMap((side) =>
        [photo, 'files new:photo'].map((column) => ({
          kind: 'unplanned',
          key: 'import place',
          column,
          side,
        }))
      )
    );
  });

  it('reads every compared table around an action, and no bookkeeping one', () => {
    expect([...Object.keys(V1_TABLES), ...V2_ONLY_TABLES].sort()).toEqual(
      [...COMPARED_TABLES].sort()
    );
    // V2's themes and community media have no V1 table; Active Storage holds
    // the files and attachments, and V1's themes hold the map configuration.
    expect(V2_ONLY_TABLES).toEqual(
      expect.arrayContaining(['community_media', 'themes'])
    );
    expect(Object.keys(V1_TABLES)).toEqual(
      expect.arrayContaining([
        'attachments',
        'communities',
        'community_map_configs',
        'external_media_links',
        'files',
        'story_places',
        'story_speakers',
      ])
    );
  });

  it('plans a link only when the action replaces it, removes an end, or adds it', () => {
    const link = (story: string, place: string) =>
      `story_places (${story}, ${place})`;
    const edit = (
      name: string,
      rows: string[],
      seen: Partial<Seen>
    ): Action => ({
      ...create,
      name,
      rows,
      effect: 'changed',
      seen: onBoth(seen),
    });
    const found = (name: string, column: string) => [
      { kind: 'unplanned', key: name, column, side: 'v1' },
      { kind: 'unplanned', key: name, column, side: 'v2' },
    ];

    // A place edit that drops the place's link to an unrelated story.
    const dropped = link('stories 30', 'places 52');
    expect(
      records(
        input({}, {}, [
          create,
          edit('edit place 52', ['places 52'], {
            changed: ['places 52'],
            removed: [dropped],
          }),
        ])
      )
    ).toEqual(found('edit place 52', dropped));
    // A story edit replaces its own links.
    expect(
      records(
        input({}, {}, [
          create,
          edit('edit story 30', ['stories 30'], {
            changed: ['stories 30'],
            removed: [link('stories 30', 'places 50')],
          }),
        ])
      )
    ).toEqual([]);
    // A delete removes an end of the link.
    const end = {
      places: [place(50), added(90)],
    };
    expect(
      records(
        input(end, end, [
          create,
          {
            ...create,
            name: 'delete place 52',
            rows: ['places 52'],
            effect: 'removed',
            seen: onBoth({
              removed: ['places 52', link('stories 30', 'places 52')],
            }),
          },
        ])
      )
    ).toEqual([]);
  });

  it('plans an added link only when it is named or both ends are rows', () => {
    const named = 'story_places (stories 30, places new:a)';
    const action = (rows: string[], added: string[]): Action => ({
      ...create,
      name: 'link',
      rows,
      seen: onBoth({ added }),
    });
    // Named in the action's rows, and present at the end on both sides.
    const linked = (id: number) => ({
      story_places: [
        { id: 1, story_id: 30, place_id: 50, sort_order: 0 },
        { id: 2, story_id: 30, place_id: id, sort_order: 1 },
      ],
    });
    expect(
      records(
        input(linked(90), linked(77), [
          create,
          action(['places new:a', named], ['places new:a', named]),
        ])
      )
    ).toEqual([]);
    // Only one end is a row of the action.
    expect(
      records(
        input({}, {}, [
          create,
          action(['places new:a'], ['places new:a', named]),
        ])
      )
    ).toEqual([
      { kind: 'unplanned', key: 'link', column: named, side: 'v1' },
      { kind: 'unplanned', key: 'link', column: named, side: 'v2' },
    ]);
    // Both ends are rows of the action.
    const namedStory = (id: number) => story(id, { title: NAME_PREFIX + 's' });
    const both = (placeId: number, storyId: number) => ({
      places: [place(50), place(52), added(placeId)],
      stories: [story(30), namedStory(storyId)],
      story_places: [
        { id: 1, story_id: 30, place_id: 50, sort_order: 0 },
        { id: 2, story_id: storyId, place_id: placeId, sort_order: 1 },
      ],
    });
    const two = 'story_places (stories new:s, places new:a)';
    expect(
      records(
        input(both(90, 31), both(77, 32), [
          create,
          action(
            ['places new:a', 'stories new:s'],
            ['places new:a', 'stories new:s', two]
          ),
        ])
      )
    ).toEqual([]);
  });

  it('lets an attachment that goes follow the owner row, with its file', () => {
    const photo = 'attachments (places new:a, place_photo, files new:p)';
    expect(
      records(
        input({}, {}, [
          create,
          {
            ...create,
            name: 'photo',
            effect: 'changed',
            rows: ['places new:a'],
            seen: onBoth({
              changed: ['places new:a'],
              removed: [photo, 'files new:p'],
            }),
          },
        ])
      )
    ).toEqual([]);
    const stray = 'attachments (places 52, place_photo, files new:p)';
    expect(
      records(
        input({}, {}, [
          create,
          {
            ...create,
            name: 'photo',
            rows: ['places new:a'],
            seen: onBoth({ added: ['places new:a', stray, 'files new:p'] }),
          },
        ])
      )
    ).toEqual([
      { kind: 'unplanned', key: 'photo', column: stray, side: 'v1' },
      { kind: 'unplanned', key: 'photo', column: 'files new:p', side: 'v1' },
      { kind: 'unplanned', key: 'photo', column: stray, side: 'v2' },
      { kind: 'unplanned', key: 'photo', column: 'files new:p', side: 'v2' },
    ]);
  });

  it('does not plan the row of an edit that removed it', () => {
    const action: Action = {
      ...create,
      name: 'edit place 52',
      rows: ['places 52'],
      effect: 'changed',
      seen: onBoth({ removed: ['places 52'] }),
    };
    expect(records(input({}, {}, [create, action]))).toEqual([
      { kind: 'no-effect', key: 'edit place 52', side: 'v1' },
      {
        kind: 'unplanned',
        key: 'edit place 52',
        column: 'places 52',
        side: 'v1',
      },
      { kind: 'no-effect', key: 'edit place 52', side: 'v2' },
      {
        kind: 'unplanned',
        key: 'edit place 52',
        column: 'places 52',
        side: 'v2',
      },
    ]);
  });

  it('reports a password that changed with nothing else', () => {
    const users = [
      { id: 21, role: 'member', password_hash: 'other', sign_in_count: 2 },
    ];
    expect(records(input({}, { users }))).toEqual([
      {
        kind: 'unplanned',
        key: 'users 21',
        column: 'password_hash',
        side: 'v2',
      },
    ]);
  });

  it('does not believe an answer that the database does not confirm', () => {
    const without = { places: [place(50), place(52)] };
    expect(records(input(without, without))).toEqual([
      { kind: 'no-effect', key: 'create place a', side: 'v1' },
      { kind: 'no-effect', key: 'create place a', side: 'v2' },
    ]);
  });

  it.each(['failed', 'invalid', 'refused'] as const)(
    'reports an action that ended as "%s" on both sides',
    (outcome) => {
      const action: Action = {
        ...create,
        name: 'other',
        v1: outcome,
        v2: outcome,
        rows: ['places new:b'],
        seen: onBoth(),
      };
      expect(records(input({}, {}, [create, action]))).toEqual([
        { kind: 'outcome', key: 'other', v1: outcome, v2: outcome },
      ]);
    }
  );

  const gone = (seen: Partial<Seen>): Action => ({
    ...create,
    name: 'delete b',
    rows: ['places new:b'],
    effect: 'removed',
    seen: onBoth(seen),
  });
  const passing: Action = {
    ...create,
    name: 'create b',
    rows: ['places new:b'],
    later: true,
    seen: onBoth({ added: ['places new:b'] }),
  };

  it('does not believe a create and a delete that never happened', () => {
    expect(
      records(
        input({}, {}, [create, passing, gone({ removed: ['places new:b'] })])
      )
    ).toEqual([]);
    const never = [{ ...passing, seen: onBoth() }, gone({})];
    expect(records(input({}, {}, [create, ...never]))).toEqual([
      { kind: 'no-effect', key: 'create b', side: 'v1' },
      { kind: 'no-effect', key: 'delete b', side: 'v1' },
      { kind: 'no-effect', key: 'create b', side: 'v2' },
      { kind: 'no-effect', key: 'delete b', side: 'v2' },
    ]);
  });

  it('wants every row and link that a create plans', () => {
    const link = 'story_places (stories 30, places new:a)';
    const action = (added: string[]): Action => ({
      ...create,
      rows: ['places new:a', link],
      seen: onBoth({ added }),
    });
    const linked = (id: number) => ({
      story_places: [
        { id: 1, story_id: 30, place_id: 50, sort_order: 0 },
        { id: 2, story_id: 30, place_id: id, sort_order: 1 },
      ],
    });
    const both = [linked(90), linked(77)] as const;
    expect(records(input(...both, [action(['places new:a', link])]))).toEqual(
      []
    );
    // Missing right after the action, and missing only at the end.
    for (const value of [
      input(...both, [action(['places new:a'])]),
      input({}, {}, [action(['places new:a', link])]),
    ])
      expect(records(value)).toEqual([
        { kind: 'no-effect', key: 'create place a', side: 'v1' },
        { kind: 'no-effect', key: 'create place a', side: 'v2' },
      ]);
  });

  it('accepts a role that must be refused only when both sides refuse it', () => {
    const denied = (
      v1: Action['v1'],
      v2: Action['v2'],
      seen: Partial<Seen> = {}
    ): Action => ({
      ...create,
      name: 'member: edit',
      v1,
      v2,
      rows: ['places 52'],
      effect: 'changed',
      mustRefuse: true,
      seen: onBoth(seen),
    });
    const outcomes = (action: Action) =>
      records(input({}, {}, [create, action]));
    expect(outcomes(denied('refused', 'refused'))).toEqual([]);
    for (const [v1, v2] of [
      ['done', 'refused'],
      ['refused', 'invalid'],
    ] as const)
      expect(
        outcomes(denied(v1, v2)).filter((r) => r.kind === 'outcome')
      ).toEqual([{ kind: 'outcome', key: 'member: edit' }]);
  });

  it('sees what a refused attempt changed, behind an edit of the same row', () => {
    const changed = [place(50), place(52, { region: 'Sul' })];
    const edit: Action = {
      ...create,
      name: 'edit',
      rows: ['places 52'],
      effect: 'changed',
      seen: onBoth({ changed: ['places 52'] }),
    };
    const refused = (seen: Partial<Seen>): Action => ({
      ...edit,
      name: 'member: edit',
      v1: 'refused',
      v2: 'refused',
      mustRefuse: true,
      seen: onBoth(seen),
    });
    const run = (seen: Partial<Seen>) =>
      records(
        input(
          { places: [...changed, added(90)] },
          { places: [...changed, added(77)] },
          [create, edit, refused(seen)]
        )
      );
    expect(run({})).toEqual([]);
    expect(run({ changed: ['places 52'] })).toEqual([
      { kind: 'changed-anyway', key: 'member: edit' },
    ]);
  });

  it('reports a changed password of a user whose role changed', () => {
    const users = (hash: string) => [
      { id: 21, role: 'editor', password_hash: hash, sign_in_count: 1 },
    ];
    const role: Action = {
      ...create,
      name: 'role',
      rows: ['users 21'],
      effect: 'changed',
      seen: onBoth({ changed: ['users 21'] }),
    };
    const run = (v1: string, v2: string) =>
      records(
        input({ users: users(v1) }, { users: users(v2) }, [create, role])
      );
    expect(run('ZZSECRET', 'ZZSECRET')).toEqual([]);
    expect(run('other', 'other')).toEqual([
      {
        kind: 'unplanned',
        key: 'users 21',
        column: 'password_hash',
        side: 'v1',
      },
      {
        kind: 'unplanned',
        key: 'users 21',
        column: 'password_hash',
        side: 'v2',
      },
    ]);
  });

  it('never takes missing or wrong bytes as equal', () => {
    const files = (stored: string | null) => ({
      files: [{ id: 'f', checksum: 'abc', stored }],
    });
    const run = (stored: string | null) => {
      const value = input(files(stored), files(stored));
      for (const side of [value.v1, value.v2])
        side.before = snapshot(files('abc'));
      return records(value);
    };
    expect(run('abc')).toEqual([]);
    for (const stored of [null, 'def'])
      expect(run(stored)).toEqual([
        { kind: 'bytes', key: 'files f', side: 'v1' },
        { kind: 'bytes', key: 'files f', side: 'v2' },
      ]);
    const broken = input();
    broken.v1.before = snapshot(files(null));
    broken.v2.before = snapshot(files(null));
    expect(isVoid(broken, compareWrites(broken))).toBe(true);
  });

  it('names what changed around an action', () => {
    const before = snapshot().tables;
    const after = snapshot({
      places: [place(50, { updated_at: 9 }), added(90)],
      users: [
        { id: 21, role: 'editor', password_hash: 'ZZSECRET', sign_in_count: 5 },
      ],
      story_places: [{ id: 2, story_id: 30, place_id: 90, sort_order: 0 }],
      attachments: [
        {
          id: 1,
          owner_type: 'place',
          owner_id: 90,
          role: 'place_photo',
          file_id: 'f',
          checksum: 'abc',
        },
      ],
    }).tables;
    const seen = seenChanges(before, after, { abc: 'photo' });
    expect(seen.added.sort()).toEqual([
      'attachments (places new:a, place_photo, files new:photo)',
      'places new:a',
      'story_places (stories 30, places new:a)',
    ]);
    expect(seen.removed.sort()).toEqual([
      'places 52',
      'story_places (stories 30, places 50)',
    ]);
    expect(seen.changed).toEqual(['users 21']);
    expect(seenChanges(before, before)).toEqual(saw());

    // These two tables have no id column.
    const settings = (zoom: number) => ({
      community_map_configs: [
        { community_id: 1, zoom: 3 },
        { community_id: 2, zoom },
      ],
      community_media: [
        { file_id: 'a', community_id: 1 },
        { file_id: 'b', community_id: 1 },
      ],
    });
    expect(seenChanges(settings(4), settings(4))).toEqual(saw());
    expect(seenChanges(settings(4), settings(5))).toEqual(
      saw({ changed: ['community_map_configs 2'] })
    );
  });

  it('wants the values that were sent, also in a draft that is edited later', () => {
    const { tables } = snapshot({
      places: [place(50), added(90)],
      stories: [story(31, { title: NAME_PREFIX + 's', topic: 'rio' })],
      story_places: [
        { id: 1, story_id: 31, place_id: 90, sort_order: 0 },
        { id: 2, story_id: 31, place_id: 50, sort_order: 1 },
      ],
    });
    const sent = { topic: 'rio', place_ids: '50,90', speaker_ids: '' };
    expect(notAsSent(tables, 'stories new:s', sent)).toEqual([]);
    expect(
      notAsSent(tables, 'stories new:s', {
        topic: 'mata',
        place_ids: '50',
        speaker_ids: '40',
      })
    ).toEqual(['place_ids', 'speaker_ids', 'topic']);
    expect(notAsSent(tables, 'stories new:other', sent)).toEqual(['*']);

    const action: Action = {
      ...passing,
      seen: {
        v1: passing.seen.v1,
        v2: { ...passing.seen.v2, notAsSent: ['region'] },
      },
    };
    expect(
      records(
        input({}, {}, [create, action, gone({ removed: ['places new:b'] })])
      )
    ).toEqual([
      { kind: 'not-as-sent', key: 'create b', column: 'region', side: 'v2' },
    ]);
  });

  it('finds two uploads that were swapped on both sides', () => {
    const swapped = (id: number) => {
      const file = (alias: string) => ({
        id: alias,
        checksum: alias,
        stored: alias,
      });
      const photo = (n: number, owner: number, alias: string) => ({
        id: n,
        owner_type: 'place',
        owner_id: owner,
        role: 'place_photo',
        file_id: alias,
        checksum: alias,
      });
      return {
        places: [
          place(50),
          place(52),
          added(id),
          added(id + 1, { name: NAME_PREFIX + 'b' }),
        ],
        files: [file('fa'), file('fb')],
        attachments: [photo(1, id, 'fb'), photo(2, id + 1, 'fa')],
      };
    };
    const files = { fa: 'a', fb: 'b' };
    const [v1, v2] = [swapped(90), swapped(77)];
    // What one upload left behind: its place, its file and its attachment.
    // The files are swapped, so place a got the file of b.
    const around = (id: number, alias: string, file: string): Seen =>
      seenChanges(
        snapshot().tables,
        snapshot({
          places: [
            place(50),
            place(52),
            added(id, { name: NAME_PREFIX + alias }),
          ],
          files: [{ id: file, checksum: file, stored: file }],
          attachments: [
            {
              id: 1,
              owner_type: 'place',
              owner_id: id,
              role: 'place_photo',
              file_id: file,
              checksum: file,
            },
          ],
        }).tables,
        files
      );
    const make = (alias: string): Action => ({
      ...create,
      name: 'create ' + alias,
      rows: [
        'places new:' + alias,
        `attachments (places new:${alias}, place_photo, files new:${alias})`,
      ],
      seen: onBoth(),
    });
    const value = input(v1, v2, [make('a'), make('b')]);
    value.plan.files = { fa: 'b', fb: 'a' };
    for (const action of value.plan.actions)
      action.seen = onBoth({ added: action.rows });
    expect(records(value)).toEqual([]);
    value.plan.files = files;
    value.plan.actions[0]!.seen = {
      v1: around(90, 'a', 'fb'),
      v2: around(77, 'a', 'fb'),
    };
    value.plan.actions[1]!.seen = {
      v1: around(91, 'b', 'fa'),
      v2: around(78, 'b', 'fa'),
    };
    for (const later of [undefined, true] as const) {
      if (later) for (const action of value.plan.actions) action.later = later;
      const found = records(value);
      // Beside these, each swapped upload is a row that no action named.
      expect(
        found.filter((r) => r.kind !== 'no-effect' && r.kind !== 'unplanned')
      ).toEqual([]);
      expect(found.filter((r) => r.kind === 'no-effect')).toEqual([
        { kind: 'no-effect', key: 'create a', side: 'v1' },
        { kind: 'no-effect', key: 'create b', side: 'v1' },
        { kind: 'no-effect', key: 'create a', side: 'v2' },
        { kind: 'no-effect', key: 'create b', side: 'v2' },
      ]);
    }
  });

  it('reports a password that an action changed and a later one put back', () => {
    const { tables } = snapshot();
    const other = snapshot({
      users: [{ ...tables.users![0]!, password_hash: 'other' }],
    }).tables;
    const seen = seenChanges(tables, other);
    expect(seen.passwords).toEqual(['password_hash']);
    const back = seenChanges(other, tables);
    const role = (name: string, v2: Seen): Action => ({
      ...create,
      name,
      rows: ['users 21'],
      effect: 'changed',
      seen: { v1: saw({ changed: ['users 21'] }), v2 },
    });
    const found = records(
      input({}, {}, [create, role('role', seen), role('role back', back)])
    );
    const record = { kind: 'unplanned', column: 'password_hash', side: 'v2' };
    expect(found).toEqual([
      { ...record, key: 'role' },
      { ...record, key: 'role back' },
    ]);
    expect(JSON.stringify([seen, found])).not.toMatch(/ZZSECRET|other/);
  });

  it('never says which side did what in an attempt that must be refused', () => {
    expect(attemptOn('places new:b')).toEqual({
      effect: 'added',
      rows: ['places new:b'],
      mustRefuse: true,
    });
    expect(attemptOn('places 52').effect).toBe('changed');

    const made = added(95, { name: NAME_PREFIX + 'b' });
    const users = [
      { id: 21, role: 'editor', password_hash: 'other', sign_in_count: 1 },
    ];
    const run = (outcome: Action['v1'], row: string, seen: Seen, end = {}) => {
      const both = (side: 'v1' | 'v2'): Input => {
        const other = side === 'v1' ? 'v2' : 'v1';
        const action = {
          ...create,
          ...attemptOn(row),
          name: 'member: try',
          [side]: outcome,
          [other]: 'refused',
          seen: { [side]: seen, [other]: saw() },
        } as unknown as Action;
        return side === 'v1'
          ? input(end, {}, [create, action])
          : input({}, end, [create, action]);
      };
      const value = both('v1');
      const lines = (from: Input) =>
        summarize(from.plan, compareWrites(from)).filter(
          (line) => !line.startsWith('rows compared')
        );
      expect(lines(value)).toEqual(lines(both('v2')));
      return records(value);
    };
    const key = 'member: try';
    const ends = (places: Row[]) => ({
      places: [place(50), place(52), added(90), ...places],
    });
    // Done, with and without an effect; refused, but the row is there.
    expect(run('done', 'places new:b', saw())).toEqual([
      { kind: 'outcome', key },
    ]);
    expect(
      run(
        'done',
        'places new:b',
        saw({ added: ['places new:b'] }),
        ends([made])
      )
    ).toEqual([{ kind: 'outcome', key }]);
    for (const seen of [saw(), saw({ added: ['places new:b'] })])
      expect(run('refused', 'places new:b', seen, ends([made]))).toEqual([
        { kind: 'changed-anyway', key },
      ]);
    expect(
      run(
        'refused',
        'users 21',
        saw({ changed: ['users 21'], passwords: ['password_hash'] }),
        { users }
      )
    ).toEqual([
      { kind: 'changed-anyway', key },
      { kind: 'unplanned', key, column: 'password_hash' },
      { kind: 'unplanned', key: 'users 21', column: 'password_hash' },
      { kind: 'unplanned', key: 'users 21', column: 'role' },
      { kind: 'value', key: 'users 21', column: 'role' },
    ]);
    // An existing row that is gone, with a link.
    const removed = ['places 50', 'story_places (stories 30, places 50)'];
    const lost = run('done', 'places 50', saw({ removed }), {
      places: [place(52), added(90)],
      story_places: [],
    });
    expect(lost).toEqual([
      { kind: 'outcome', key },
      { kind: 'only-one-side', key: 'places 50' },
      { kind: 'only-one-side', key: removed[1] },
    ]);
  });

  it('keeps what an edit left wrong in the row of a later bad attempt', () => {
    const link = 'story_places (stories 30, places 52)';
    const edit: Action = {
      ...create,
      name: 'edit place 52',
      rows: ['places 52'],
      effect: 'changed',
      seen: onBoth({ changed: ['places 52'] }),
    };
    const row = (id: number, region: string) => ({
      places: [place(50), place(52, { region }), added(id)],
    });
    const run = (seen: Partial<Seen>) => {
      const attempt: Action = {
        ...create,
        ...attemptOn('places 52'),
        name: 'member: edit places 52',
        v1: 'refused',
        v2: 'invalid',
        seen: { v1: saw(), v2: saw(seen) },
      };
      const value = input(row(90, 'Sul'), row(77, 'Leste'), [
        create,
        edit,
        attempt,
      ]);
      const links = [
        { id: 1, story_id: 30, place_id: 50, sort_order: 0 },
        { id: 2, story_id: 30, place_id: 52, sort_order: 1 },
      ];
      for (const side of [value.v1, value.v2])
        side.before.tables.story_places = links;
      value.v1.after.tables.story_places = links;
      return records(value);
    };
    const outcome = { kind: 'outcome', key: 'member: edit places 52' };
    const field = { kind: 'value', key: 'places 52', column: 'region' };
    // The attempt changed nothing, so these are not about it.
    expect(run({})).toEqual([
      outcome,
      { ...field, v1: 'text of 3', v2: 'text of 5' },
      { kind: 'only-v1', key: link },
    ]);
    // It changed the row too: still reported, but without a side.
    expect(run({ changed: ['places 52'] })).toEqual([
      outcome,
      field,
      { kind: 'only-one-side', key: link },
    ]);
  });

  it('proves nothing without an equal start, a common action and a change', () => {
    const other = input();
    other.v2.before.tables.places = [place(50), place(52, { region: 'Sul' })];
    expect(isVoid(other, compareWrites(other))).toBe(true);
    const apart = input({}, {}, [{ ...create, v2: 'refused' }]);
    expect(isVoid(apart, compareWrites(apart))).toBe(true);
    const same = input();
    same.v1.after = snapshot();
    expect(isVoid(same, compareWrites(same))).toBe(true);
  });

  it('stops at a table that it does not know', () => {
    expect(() => records(input({ songs: [] }))).toThrow();
  });

  it('prints no value', () => {
    const value = input({}, { places: [place(52), added(77)], stories: [] });
    const report = compareWrites(value);
    expect(report.records.length).toBeGreaterThan(0);
    expect(summarize(value.plan, report).join('\n')).not.toMatch(
      /ZZSECRET|Norte/
    );
  });
});

describe('V1 forms', () => {
  const page = `<html><meta name="csrf-token" content="t&amp;1">
    <form class="search" action="/en/member/search"><input name="q"></form>
    <form action="/en/member/places/5" method="post"><input type="hidden" name="_method" value="patch">
      <input type="text" name="place[name]" value="Rio &quot;A&quot;">
      <textarea name="place[description]">
one
two &lt;b&gt;</textarea>
      <input type="file" name="place[photo]"><input type="hidden" name="place[story_ids][]" value="">
      <input type="checkbox" name="place[story_ids][]" value="7" checked="checked">
      <input type="checkbox" name="place[story_ids][]" value="8">
      <select name="place[kind]"><option value="">x</option><option selected="selected" value="b">y</option></select>
      <input type="submit" name="commit" value="Save"></form></html>`;
  const sent = (form: V1Form) => {
    const { headers, rawBody } = form.body();
    const boundary = headers['content-type'].split('boundary=')[1]!;
    return new TextDecoder()
      .decode(rawBody)
      .split('--' + boundary)
      .slice(1, -1)
      .map((part) => part.replace('\r\nContent-Disposition: form-data; ', ''));
  };

  it('sends what a browser sends when nothing is touched', () => {
    const form = V1Form.read(page, 'place[name]');
    expect(form.action).toBe('/en/member/places/5');
    expect(sent(form)).toEqual([
      'name="_method"\r\n\r\npatch\r\n',
      'name="place[name]"\r\n\r\nRio "A"\r\n',
      'name="place[description]"\r\n\r\none\r\ntwo <b>\r\n',
      // Without the empty filename V1 deletes the photo that is there.
      'name="place[photo]"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n',
      'name="place[story_ids][]"\r\n\r\n\r\n',
      'name="place[story_ids][]"\r\n\r\n7\r\n',
      'name="place[kind]"\r\n\r\nb\r\n',
    ]);
  });

  it('sends the text, the boxes and the file that were chosen', () => {
    const form = V1Form.read(page, 'place[name]')
      .fill('place[name]', 'B')
      .tick('place[story_ids][]', ['8'])
      .attach('place[photo]', {
        name: 'a.png',
        type: 'image/png',
        bytes: new Uint8Array([65]),
      });
    const parts = sent(form);
    expect(parts).toContain('name="place[name]"\r\n\r\nB\r\n');
    expect(parts).toContain(
      'name="place[photo]"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nA\r\n'
    );
    expect(parts.filter((p) => p.includes('story_ids'))).toEqual([
      'name="place[story_ids][]"\r\n\r\n\r\n',
      'name="place[story_ids][]"\r\n\r\n8\r\n',
    ]);
  });

  it('refuses what the page does not offer', () => {
    const form = V1Form.read(page, 'place[name]');
    expect(() => form.fill('place[owner]', 'x')).toThrow(LayoutError);
    expect(() => form.fill('place[kind]', 'z')).toThrow(LayoutError);
    expect(() => form.tick('place[story_ids][]', ['9'])).toThrow(LayoutError);
    expect(() =>
      form.attach('place[name]', {
        name: '',
        type: '',
        bytes: new Uint8Array(),
      })
    ).toThrow(LayoutError);
    expect(() => V1Form.read(page, 'story[title]')).toThrow(LayoutError);
  });

  it('reads the token of the page', () => {
    expect(pageToken(page)).toBe('t&1');
    expect(() => pageToken('<html></html>')).toThrow(LayoutError);
  });
});
