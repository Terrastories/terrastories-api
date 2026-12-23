/**
 * Speaker consent withdrawal (WF-05, SPEC-V2 Appendix A.4) through the real
 * routes: every surface that can name a speaker or serve their photo is read
 * while the speaker is active, withdrawn and active again, so a surface that
 * never showed the speaker cannot pass as one that hides them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { CommunityExportRepository } from '../../src/repositories/community-export.repository.js';
import { CommunityWritesRepository } from '../../src/repositories/community-writes.repository.js';
import { deriveUserIdentityColumns } from '../../src/shared/utils/derived-columns.js';
import {
  closeResilienceFixtures,
  createResilienceFixture,
  failAfterStatement,
  RESILIENCE_NOW,
} from './resilience-fixture.js';

type Fixture = Awaited<ReturnType<typeof createResilienceFixture>>;

const NAME = 'Resilience Speaker A';
const GUILD = 'Withdrawal Guild';
const PUBLIC = '/v2/public/communities/resilience-nation';
const EXPLORE = '/explore/communities/resilience-nation';

afterEach(closeResilienceFixtures);

async function addUser(
  fixture: Fixture,
  handle: string,
  role: 'viewer' | 'editor',
  communityId: number,
  slug: string
): Promise<string> {
  const email = `${handle}@withdrawal.example.test`;
  const [source] = await fixture.db
    .select()
    .from(fixture.tables.users)
    .where(eq(fixture.tables.users.id, fixture.ids.member));
  const { id: _id, ...columns } = source!;
  await fixture.db.insert(fixture.tables.users).values({
    ...columns,
    email,
    username: handle,
    ...deriveUserIdentityColumns({ email, username: handle }),
    role,
    communityId,
  });
  return fixture.login(email, slug);
}

async function setup() {
  const fixture = await createResilienceFixture();
  const { ids, request, cookies } = fixture;
  await fixture.db
    .update(fixture.tables.speakers)
    .set({ affiliation: GUILD })
    .where(eq(fixture.tables.speakers.id, ids.speakerA));
  // Speaker B keeps the story in Explore, which needs one visible speaker.
  const story = await fixture.createStory('Withdrawal story', {
    visibility: 'public',
    placeIds: [ids.placeA],
    speakerIds: [ids.speakerA, ids.speakerB],
    interviewerId: ids.speakerA,
  });
  const photo = (await fixture.uploadMedia()).data.id;
  const attach = async (ownerType: string, ownerId: number, role: string) => {
    const response = await request('POST', '/v2/attachments', {
      cookie: cookies.editor,
      body: { fileId: photo, ownerType, ownerId, role },
    });
    expect(response.status).toBe(201);
  };
  await attach('speaker', ids.speakerA, 'speaker_photo');
  const setStatus = (status: unknown, cookie: string = cookies.editor) =>
    request('PATCH', `/v2/speakers/${ids.speakerA}`, {
      cookie,
      body: { status },
    });
  const get = async (path: string, cookie?: string) => {
    const response = await request('GET', path, { cookie });
    return { status: response.status, text: await response.text() };
  };
  const audits = () =>
    fixture.db
      .select()
      .from(fixture.tables.auditEntries)
      .where(eq(fixture.tables.auditEntries.resourceType, 'speaker'))
      .orderBy(asc(fixture.tables.auditEntries.id));
  return {
    ...fixture,
    storyId: story.data.id,
    photo,
    attach,
    setStatus,
    get,
    audits,
    viewer: await addUser(
      fixture,
      'viewer',
      'viewer',
      ids.own,
      'resilience-nation'
    ),
    foreignEditor: await addUser(
      fixture,
      'foreign',
      'editor',
      ids.foreign,
      'foreign-nation'
    ),
  };
}

describe('speaker withdrawal (SPEC-V2 A.4)', () => {
  it('removes the speaker from every public, viewer and member surface and restores them', async () => {
    const f = await setup();
    const { speakerA } = f.ids;
    const readers = [
      { who: 'anonymous', prefix: PUBLIC, cookie: undefined },
      { who: 'viewer', prefix: '/v2', cookie: f.viewer },
      { who: 'member', prefix: '/v2', cookie: f.cookies.member },
    ];
    // Each surface names the speaker (or their affiliation) while active.
    const surfaces = readers.flatMap(({ who, prefix, cookie }) => [
      { who, cookie, path: `${prefix}/speakers` },
      { who, cookie, path: `${prefix}/stories` },
      { who, cookie, path: `${prefix}/stories/${f.storyId}` },
      {
        who,
        cookie,
        path: prefix === PUBLIC ? PUBLIC : '/v2/community',
      },
    ]);
    surfaces.push(
      {
        who: 'viewer search',
        cookie: f.viewer,
        path: '/v2/speakers?search=speaker%20a',
      },
      { who: 'explore community', cookie: undefined, path: EXPLORE },
      {
        who: 'explore story',
        cookie: undefined,
        path: `${EXPLORE}/stories/${f.storyId}`,
      }
    );

    const check = async (visible: boolean) => {
      for (const { who, path, cookie } of surfaces) {
        const label = `${who} ${path} visible=${visible}`;
        const { status, text } = await f.get(path, cookie);
        expect(status, label).toBe(200);
        expect(text.includes(NAME), label).toBe(visible);
        if (!visible) expect(text, label).not.toContain(GUILD);
        if (!visible) expect(text, label).not.toContain(f.photo);
      }
      for (const { who, prefix, cookie } of readers) {
        const label = `${who} visible=${visible}`;
        const expected = visible ? 200 : 404;
        expect(
          (await f.get(`${prefix}/speakers/${speakerA}`, cookie)).status,
          label
        ).toBe(expected);
        const list = JSON.parse(
          (await f.get(`${prefix}/speakers`, cookie)).text
        );
        expect(list.meta.total, label).toBe(visible ? 2 : 1);
        expect(JSON.stringify(list), label).not.toContain('"status"');
        for (const filter of [
          `speaker=${speakerA}`,
          `affiliation=${encodeURIComponent(GUILD)}`,
        ]) {
          const found = JSON.parse(
            (await f.get(`${prefix}/stories?${filter}`, cookie)).text
          );
          expect(found.meta.total, `${label} ${filter}`).toBe(visible ? 1 : 0);
          expect(found.data.points.length, `${label} ${filter}`).toBe(
            visible ? 1 : 0
          );
        }
        for (const range of [undefined, 'bytes=0-7']) {
          const response = await f.request(
            'GET',
            `${prefix}/media/${f.photo}`,
            { cookie, headers: range ? { range } : {} }
          );
          expect(response.status, `${label} ${range}`).toBe(
            visible ? (range ? 206 : 200) : 404
          );
          expect(response.headers.get('cache-control')).toBe('no-store');
        }
      }
      const probe = JSON.parse(
        (await f.get(`${EXPLORE}/stories?speakers[]=${speakerA}`)).text
      );
      expect(probe.meta.total).toBe(visible ? 1 : 0);
    };

    await check(true);
    expect((await f.setStatus('inactive')).status).toBe(200);
    await check(false);
    expect((await f.setStatus('active')).status).toBe(200);
    await check(true);
  });

  it('keeps the record, its relations and its photo for editors and admins', async () => {
    const f = await setup();
    await f.setStatus('inactive');
    for (const cookie of [f.cookies.editor, f.cookies.admin]) {
      const speaker = JSON.parse(
        (await f.get(`/v2/speakers/${f.ids.speakerA}`, cookie)).text
      ).data;
      expect(speaker).toMatchObject({
        name: NAME,
        status: 'inactive',
        photo: { fileId: f.photo },
      });
      const story = JSON.parse(
        (await f.get(`/v2/stories/${f.storyId}`, cookie)).text
      ).data;
      expect(story.interviewer.status).toBe('inactive');
      expect(
        story.speakers.map((s: { id: number; status: string }) => [
          s.id,
          s.status,
        ])
      ).toEqual([
        [f.ids.speakerA, 'inactive'],
        [f.ids.speakerB, 'active'],
      ]);
      expect((await f.get(`/v2/media/${f.photo}`, cookie)).status).toBe(200);
    }
  });

  it('refuses the photo even when a readable story, place or community also uses the file', async () => {
    const f = await setup();
    await f.attach('story', f.storyId, 'story_media');
    await f.attach('place', f.ids.placeA, 'place_photo');
    // Branding needs an administrator.
    expect(
      (
        await f.request('POST', '/v2/attachments', {
          cookie: f.cookies.admin,
          body: {
            fileId: f.photo,
            ownerType: 'community',
            ownerId: f.ids.own,
            role: 'community_display_image',
          },
        })
      ).status
    ).toBe(201);
    const reads = [
      { path: `${PUBLIC}/media/${f.photo}`, cookie: undefined },
      { path: `/v2/media/${f.photo}`, cookie: f.viewer },
      { path: `/v2/media/${f.photo}`, cookie: f.cookies.member },
    ];
    const projections = [
      { path: `${PUBLIC}/stories/${f.storyId}`, cookie: undefined },
      { path: `${PUBLIC}/places/${f.ids.placeA}`, cookie: undefined },
      { path: `/v2/stories/${f.storyId}`, cookie: f.viewer },
      { path: `/v2/places/${f.ids.placeA}`, cookie: f.cookies.member },
    ];
    const check = async (visible: boolean) => {
      for (const { path, cookie } of reads)
        expect((await f.get(path, cookie)).status, path).toBe(
          visible ? 200 : 404
        );
      for (const { path, cookie } of projections) {
        const { status, text } = await f.get(path, cookie);
        expect(status, path).toBe(200);
        expect(text.includes(f.photo), path).toBe(visible);
      }
    };
    await check(true);
    await f.setStatus('inactive');
    await check(false);
    await f.setStatus('active');
    await check(true);
  });

  it('lets only same-community editors and admins set the status', async () => {
    const f = await setup();
    const denied: Array<[string, string, number]> = [
      ['anonymous', '', 401],
      ['viewer', f.viewer, 403],
      ['member', f.cookies.member, 403],
      ['super admin', f.cookies.superAdmin, 403],
      ['foreign editor', f.foreignEditor, 404],
    ];
    for (const [who, cookie, status] of denied) {
      const response = await f.setStatus('inactive', cookie);
      expect(response.status, who).toBe(status);
      expect(await response.text(), who).not.toContain('status');
    }
    for (const invalid of ['withdrawn', null, false])
      expect((await f.setStatus(invalid)).status).toBe(400);
    expect(
      (
        await f.request('POST', '/v2/speakers', {
          cookie: f.cookies.editor,
          body: { name: 'Born withdrawn', status: 'inactive' },
        })
      ).status
    ).toBe(400);
    expect(await f.audits()).toEqual([]);
    expect((await f.setStatus('inactive', f.cookies.admin)).status).toBe(200);
  });

  it('writes one content-free audit entry per real change, with the change or not at all', async () => {
    const f = await setup();
    await f.setStatus('inactive');
    await f.setStatus('inactive');
    // Other edits neither reactivate the speaker nor add a status entry.
    const rename = await f.request('PATCH', `/v2/speakers/${f.ids.speakerA}`, {
      cookie: f.cookies.editor,
      body: { affiliation: 'Elsewhere' },
    });
    expect(((await rename.json()) as any).data.status).toBe('inactive');
    await f.setStatus('active');
    const rows = await f.audits();
    expect(rows.map((row) => row.action)).toEqual([
      'speaker.status.inactive',
      'speaker.status.active',
    ]);
    for (const row of rows)
      expect(row).toMatchObject({
        communityId: f.ids.own,
        actorId: f.ids.editor,
        resourceIds: [f.ids.speakerA],
        outcome: 'success',
        ipAddress: null,
        userAgent: null,
      });
    expect(JSON.stringify(rows)).not.toContain(NAME);

    const failure = failAfterStatement(
      f.sqlite,
      (sql) => /^update "speakers"/i.test(sql),
      'all'
    );
    expect((await f.setStatus('inactive')).status).toBe(500);
    expect(failure.fired).toBe(true);
    failure.spy.mockRestore();
    expect(await f.audits()).toHaveLength(2);
    expect((await f.get(`${PUBLIC}/speakers/${f.ids.speakerA}`)).status).toBe(
      200
    );
  });

  it('judges the change inside the D1 batch, not on an earlier read', async () => {
    const f = await setup();
    const batches: string[][] = [];
    let before: (() => void) | undefined;
    // The D1 surface: every statement of a batch in one SQLite transaction.
    const d1 = Object.assign(Object.create(f.db) as object, {
      batch: async (
        statements: Array<{ toSQL(): { sql: string; params: unknown[] } }>
      ) => {
        before?.();
        const queries = statements.map((statement) => statement.toSQL());
        batches.push(queries.map(({ sql }) => sql));
        return f.sqlite.transaction(() =>
          queries.map(({ sql, params }) => {
            const prepared = f.sqlite.prepare(sql);
            return prepared.reader
              ? prepared.all(...params)
              : prepared.run(...params);
          })
        )();
      },
    });
    const repository = new CommunityWritesRepository(d1 as never);
    const set = (speakerId: number, status: 'active' | 'inactive') =>
      repository.updateSpeaker(f.ids.own, f.ids.editor, speakerId, { status });

    expect(await set(f.ids.speakerA, 'inactive')).toBe(true);
    expect(batches).toEqual([
      [
        expect.stringMatching(/^insert into "audit_entries"/i),
        expect.stringMatching(/^update "speakers"/i),
      ],
    ]);
    // A concurrent reactivation lands first: ours is a no-op, not a second entry.
    before = () =>
      f.sqlite
        .prepare('UPDATE speakers SET is_active = 1 WHERE id = ?')
        .run(f.ids.speakerA);
    expect(await set(f.ids.speakerA, 'active')).toBe(true);
    before = undefined;
    expect(await set(999999, 'inactive')).toBe(false);
    expect((await f.audits()).map((row) => row.action)).toEqual([
      'speaker.status.inactive',
    ]);
  });

  it('records the withdrawn speaker, relation and status in the community export', async () => {
    const f = await setup();
    await f.setStatus('inactive');
    const exports = new CommunityExportRepository(f.db);
    const snapshot = await exports.readCommunityExportSnapshot(f.ids.own);
    const speaker = snapshot!.speakers.find((s) => s.id === f.ids.speakerA);
    expect(speaker).toMatchObject({ name: NAME, isActive: false });
    expect(snapshot!.storySpeakers.map((edge) => edge.speakerId)).toContain(
      f.ids.speakerA
    );
  });
});

describe('CSV imports and withdrawn speakers', () => {
  const preview = async (
    f: Awaited<ReturnType<typeof setup>>,
    kind: 'speakers' | 'stories',
    csv: string,
    duplicateStrategy?: 'skip'
  ) => {
    const form = new FormData();
    form.set('kind', kind);
    if (duplicateStrategy) form.set('duplicateStrategy', duplicateStrategy);
    form.set('file', new File([csv], `${kind}.csv`, { type: 'text/csv' }));
    const response = await f.request('POST', '/v2/imports/preview', {
      cookie: f.cookies.editor,
      rawBody: form,
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as any).data;
  };
  const commit = (f: Awaited<ReturnType<typeof setup>>, id: number) =>
    f.request('POST', `/v2/imports/${id}/commit`, {
      cookie: f.cookies.editor,
    });
  const named = (f: Awaited<ReturnType<typeof setup>>, name: string) =>
    f.db
      .select()
      .from(f.tables.speakers)
      .where(eq(f.tables.speakers.name, name));

  it('links a story row to the withdrawn record, which stays withdrawn', async () => {
    const f = await setup();
    await f.setStatus('inactive');
    const manifest = await preview(
      f,
      'stories',
      `title,visibility,speakerNames\nImported tale,public,${NAME.toUpperCase()}\n`
    );
    expect((await commit(f, manifest.id)).status).toBe(200);

    const rows = await f.db.select().from(f.tables.speakers);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === f.ids.speakerA)!.isActive).toBe(false);
    const list = JSON.parse((await f.get(`${PUBLIC}/stories`)).text).data;
    const imported = list.stories.find(
      (story: { title: string }) => story.title === 'Imported tale'
    );
    expect(imported.speakers).toEqual([]);
    const managed = JSON.parse(
      (await f.get(`/v2/stories/${imported.id}`, f.cookies.editor)).text
    ).data;
    expect(managed.speakers).toMatchObject([
      { id: f.ids.speakerA, status: 'inactive' },
    ]);
  });

  it('treats a speaker row naming a withdrawn speaker as a duplicate', async () => {
    const f = await setup();
    await f.setStatus('inactive');
    const csv = `name\n${NAME}\n`;
    const refused = await preview(f, 'speakers', csv);
    expect(JSON.stringify(refused.rowErrors)).toContain('duplicate_record');
    expect((await commit(f, refused.id)).status).toBe(422);
    await preview(f, 'speakers', csv, 'skip');
    expect(await named(f, NAME)).toMatchObject([{ isActive: false }]);
  });

  it.each([
    [
      'stories',
      'title,visibility,speakerNames\nLate tale,public,Late Speaker\n',
    ],
    ['speakers', 'name\nLate Speaker\n'],
  ] as const)(
    'refuses a %s commit that would recreate a speaker withdrawn after the preview',
    async (kind, csv) => {
      const f = await setup();
      const manifest = await preview(f, kind, csv);
      await f.db.insert(f.tables.speakers).values({
        name: 'Late Speaker',
        communityId: f.ids.own,
        isActive: false,
        createdAt: RESILIENCE_NOW,
        updatedAt: RESILIENCE_NOW,
      });
      expect((await commit(f, manifest.id)).status).toBe(409);
      expect(await named(f, 'Late Speaker')).toMatchObject([
        { isActive: false },
      ]);
    }
  );
});
