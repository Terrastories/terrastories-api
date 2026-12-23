/**
 * Speaker consent withdrawal (WF-05, SPEC-V2 Appendix A.4) through the real
 * routes: every surface that can name a speaker or serve their photo is read
 * while the speaker is active, withdrawn and active again, so a surface that
 * never showed the speaker cannot pass as one that hides them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { communityMediaSqlite } from '../../src/db/schema/sessions.js';
import { CommunityExportRepository } from '../../src/repositories/community-export.repository.js';
import { CommunityWritesRepository } from '../../src/repositories/community-writes.repository.js';
import { ImportsRepository } from '../../src/repositories/imports.repository.js';
import { planImportCommit } from '../../src/shared/utils/import-commit-plan.js';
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

afterEach(async () => {
  vi.restoreAllMocks();
  await closeResilienceFixtures();
});

/** The D1 surface over SQLite: a batch runs in one transaction. */
function d1Over(f: Fixture, beforeBatch: () => void) {
  const batches: Array<Array<{ sql: string; params: unknown[] }>> = [];
  const db = Object.assign(Object.create(f.db) as object, {
    batch: async (
      statements: Array<{ toSQL(): { sql: string; params: unknown[] } }>
    ) => {
      beforeBatch();
      const queries = statements.map((statement) => statement.toSQL());
      batches.push(queries);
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
  return { db, batches };
}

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
        if (cookie)
          expect(
            (await f.get(`/v2/media/${f.photo}/metadata`, cookie)).status,
            `${label} metadata`
          ).toBe(expected);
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

  // One source at a time: a surface that drops the file for another reason, or
  // shows it through another source, cannot stand in for the gate under test.
  it.each([
    'branding attachment',
    'community_media row',
    'static map',
  ] as const)(
    'drops the photo from community projections when it is also the %s',
    async (source) => {
      const f = await setup();
      const { admin, editor, member } = f.cookies;
      if (source === 'branding attachment') {
        const response = await f.request('POST', '/v2/attachments', {
          cookie: admin,
          body: {
            fileId: f.photo,
            ownerType: 'community',
            ownerId: f.ids.own,
            role: 'community_display_image',
          },
        });
        expect(response.status).toBe(201);
      } else if (source === 'community_media row') {
        await f.db.insert(communityMediaSqlite).values({
          communityId: f.ids.own,
          fileId: f.photo,
          kind: 'branding',
        });
      } else {
        await f.db.insert(f.tables.communityMapConfigs).values({
          communityId: f.ids.own,
          staticMapFileId: f.photo,
          createdAt: RESILIENCE_NOW,
          updatedAt: RESILIENCE_NOW,
        });
      }
      const isMap = source === 'static map';
      const own = isMap
        ? ['/v2/community', '/v2/community/map-config']
        : ['/v2/community'];
      const gated = [
        ['/v2/public/communities', undefined],
        [PUBLIC, undefined],
        ['/explore/communities', undefined],
        // The Explore detail has no static map field.
        ...(isMap ? [] : [[EXPLORE, undefined] as const]),
        ...own.flatMap((path) => [
          [path, f.viewer] as const,
          [path, member] as const,
        ]),
      ] as const;
      const check = async (visible: boolean) => {
        for (const [path, cookie] of gated) {
          const { status, text } = await f.get(path, cookie);
          expect(status, path).toBe(200);
          expect(text.includes(f.photo), `${path} visible=${visible}`).toBe(
            visible
          );
        }
        for (const path of own)
          for (const cookie of [editor, admin])
            expect((await f.get(path, cookie)).text, path).toContain(f.photo);
        // Explore serves branding bytes by file id through community_media.
        if (source === 'community_media row')
          expect((await f.get(`/explore/media/${f.photo}`)).status).toBe(
            visible ? 200 : 404
          );
      };
      await check(true);
      expect((await f.setStatus('inactive')).status).toBe(200);
      await check(false);
      expect((await f.setStatus('active')).status).toBe(200);
      await check(true);
    }
  );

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
    let before: (() => void) | undefined;
    const { db: d1, batches } = d1Over(f, () => before?.());
    const repository = new CommunityWritesRepository(d1 as never);
    const set = (speakerId: number, status: 'active' | 'inactive') =>
      repository.updateSpeaker(f.ids.own, f.ids.editor, speakerId, { status });

    expect(await set(f.ids.speakerA, 'inactive')).toBe(true);
    expect(batches.map((batch) => batch.map(({ sql }) => sql))).toEqual([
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

  /** A speaker created and withdrawn after the preview. */
  const withdrawLateSpeaker = (
    f: Awaited<ReturnType<typeof setup>>,
    name: string
  ) =>
    f.db.insert(f.tables.speakers).values({
      name,
      communityId: f.ids.own,
      isActive: false,
      createdAt: RESILIENCE_NOW,
      updatedAt: RESILIENCE_NOW,
    });
  const expectNothingApplied = async (
    f: Awaited<ReturnType<typeof setup>>,
    manifestId: number,
    withdrawnName: string,
    status = 'failed'
  ) => {
    const speakers = await f.db.select().from(f.tables.speakers);
    expect(speakers).toHaveLength(3);
    expect(speakers.at(-1)).toMatchObject({
      name: withdrawnName,
      isActive: false,
    });
    expect(await f.db.select().from(f.tables.stories)).toHaveLength(1);
    const [manifest] = await f.db
      .select()
      .from(f.tables.importManifests)
      .where(eq(f.tables.importManifests.id, manifestId));
    expect(manifest!.status).toBe(status);
  };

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
    'refuses a %s commit when the speaker is withdrawn just before its atomic write',
    async (kind, csv) => {
      const f = await setup();
      const manifest = await preview(f, kind, csv);
      // After every check the service makes, and with another spelling: the
      // commit itself must judge the name, by the rule the preview used.
      const commitManifest = ImportsRepository.prototype.commitManifest;
      const raced = vi
        .spyOn(ImportsRepository.prototype, 'commitManifest')
        .mockImplementationOnce(async function (
          this: ImportsRepository,
          input
        ) {
          await withdrawLateSpeaker(f, 'LATE SPEAKER');
          return commitManifest.call(this, input);
        });
      expect((await commit(f, manifest.id)).status).toBe(409);
      expect(raced).toHaveBeenCalledTimes(1);
      await expectNothingApplied(f, manifest.id, 'LATE SPEAKER');
    }
  );

  it.each([
    ['the same name', 'LATE SPEAKER'],
    ['a name with JSON and SQL quotes', `L'"\\ate`],
  ])(
    'aborts the D1 batch when a speaker with %s is withdrawn after the names were judged',
    async (_label, name) => {
      const f = await setup();
      await f.setStatus('inactive');
      const manifest = await preview(
        f,
        'speakers',
        `name\n"${name.toLowerCase().replaceAll('"', '""')}"\n`
      );
      let race = true;
      const { db, batches } = d1Over(f, () => {
        if (race) withdrawLateSpeaker(f, name).run();
      });
      const repository = new ImportsRepository(db as never);
      const row = await repository.getManifestById(f.ids.own, manifest.id);
      const [actor] = await f.db
        .select()
        .from(f.tables.users)
        .where(eq(f.tables.users.id, f.ids.editor));
      const run = () =>
        repository.commitManifest({
          communityId: f.ids.own,
          actorId: f.ids.editor,
          actor: actor as never,
          manifest: row!,
          now: RESILIENCE_NOW,
          dailyLimitWindow: { startMs: 0, endMs: 1 },
        });
      expect(await run()).toEqual({ status: 'failed_reference' });
      await expectNothingApplied(f, manifest.id, name, 'previewed');

      // The statement stays within the plan, and without the race the very
      // same guard lets the commit through although a speaker is withdrawn.
      const [guard] = batches[0]!;
      const planned = planImportCommit({
        normalizedData: row!.normalizedRows,
        stagedFileIds: row!.stagedFileIds,
        sourceFileName: null,
        manifestPayloadBytes: 0,
        sourceFilePayloadBytes: 0,
      }).commitStatements;
      expect(planned).toHaveLength(batches[0]!.length);
      expect(planned[0]!.label).toBe('commit.withdrawn_speaker_guard');
      expect(guard!.params.length).toBeLessThanOrEqual(planned[0]!.boundParams);
      race = false;
      await f.db
        .delete(f.tables.speakers)
        .where(eq(f.tables.speakers.name, name));
      await run();
      expect(
        (await f.db.select().from(f.tables.speakers)).filter(
          (speaker) => speaker.isActive
        )
      ).toHaveLength(2);
      expect(
        (await repository.getManifestById(f.ids.own, manifest.id))!.status
      ).toBe('committed');
    }
  );

  it('refuses a D1 commit whose guards push the batch over the statement limit', async () => {
    const f = await setup();
    const manifest = await preview(f, 'speakers', 'name\nNew Speaker\n');
    // Two of these names fit one guard statement.
    const withdraw = (count: number) =>
      f.db.insert(f.tables.speakers).values(
        Array.from({ length: count }, (_, index) => ({
          name: `${index}${'x'.repeat(50_000)}`,
          communityId: f.ids.own,
          isActive: false,
          createdAt: RESILIENCE_NOW,
          updatedAt: RESILIENCE_NOW,
        }))
      );
    const { db, batches } = d1Over(f, () => undefined);
    const repository = new ImportsRepository(db as never);
    const row = (await repository.getManifestById(f.ids.own, manifest.id))!;
    // 497 speakers with a photo are 994 statements, 996 with the audit entry
    // and the manifest. The plan also counts the three of a preview, which
    // leaves room for one guard.
    const [template] = row.normalizedRows.rows;
    const oversized = {
      ...row,
      normalizedRows: {
        ...row.normalizedRows,
        rows: Array.from({ length: 497 }, (_, index) => ({
          ...template!,
          name: `New ${index}`,
          normalizedName: `new ${index}`,
          attachments: [
            {
              fileId: f.photo,
              role: 'speaker_photo',
              ordinal: 0,
              stagedByManifest: false,
            },
          ],
        })),
      },
    } as typeof row;
    const [actor] = await f.db
      .select()
      .from(f.tables.users)
      .where(eq(f.tables.users.id, f.ids.editor));
    const run = () =>
      repository.commitManifest({
        communityId: f.ids.own,
        actorId: f.ids.editor,
        actor: actor as never,
        manifest: oversized,
        now: RESILIENCE_NOW,
        dailyLimitWindow: null,
      });

    await withdraw(3);
    const before = (await f.db.select().from(f.tables.speakers)).length;
    const refused = await run();
    expect(refused).toMatchObject({
      status: 'd1_budget_exceeded',
      plan: { summary: { statementCount: 1001, withinD1Budget: false } },
    });
    expect(batches).toEqual([]);
    expect(await f.db.select().from(f.tables.speakers)).toHaveLength(before);

    vi.spyOn(
      ImportsRepository.prototype,
      'commitManifest'
    ).mockResolvedValueOnce(refused);
    const response = await commit(f, manifest.id);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'd1_budget_exceeded' });
    expect(
      (await repository.getManifestById(f.ids.own, manifest.id))!.status
    ).toBe('previewed');
    vi.restoreAllMocks();

    // One withdrawn speaker fewer needs one guard: exactly the limit.
    f.sqlite
      .prepare('DELETE FROM speakers WHERE id = (SELECT MAX(id) FROM speakers)')
      .run();
    await run();
    expect(batches[0]).toHaveLength(997);
  });
});
