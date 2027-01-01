/**
 * The write steps of `npm run walkthrough:user` (step 5 of its brief): what
 * a person with the role of the account changes. They run only without
 * --read-only, and only on records this run made: every name starts with
 * "qa-" and the run id. Each change is read back, field by field. The two
 * exceptions are the own profile and the own password, which are put back,
 * and the settings an admin saves with the values they already have.
 *
 * What a request may make is written down before it is sent (change(),
 * real-user-shared.ts). A request whose answer leaves that open is left to
 * the cleanup, which repairs the copy or says what is left.
 */
import { PNG_BYTES, multipart, wavBytes } from './client.js';
import { randomPassword } from './kdf.js';
import type { Reason, Step, StepResult } from './real-user-report.js';
import {
  Chain,
  attach,
  at,
  change,
  changePassword,
  disableUser,
  idOf,
  keepsDisplayName,
  named,
  object,
  pagesOf,
  passwordUnknown,
  readDisplayName,
  removeFile,
  removeRecord,
  same,
  sendDisplayNameBack,
  sendPasswordBack,
  signInNew,
  upload,
  type Ctx,
  type Row,
} from './real-user-shared.js';
import type { Reply } from './client.js';

type Kind = 'content' | 'admin' | 'own';

/** Why a whole group of steps cannot run: the role, or --read-only. */
function reasonFor(ctx: Ctx, kind: Kind): Reason | undefined {
  if (ctx.readOnly) return '--read-only';
  const role = ctx.state.role;
  if (kind === 'content' && role !== 'editor' && role !== 'admin')
    return role === 'viewer'
      ? 'a viewer cannot write'
      : 'a member cannot write';
  if (kind === 'admin' && role !== 'admin') return 'only an admin may';
  return undefined;
}

/** The first step of a group. It says when the whole group cannot run. */
async function head<T>(
  ctx: Ctx,
  kind: Kind,
  id: string,
  say: string,
  body: (s: Step) => Promise<T>
): Promise<StepResult<T>> {
  const reason = reasonFor(ctx, kind);
  return ctx.report.step<T>(id, say, async (s) => {
    if (reason) {
      s.end.notPossible(reason);
      return undefined as T;
    }
    return body(s);
  });
}

/**
 * A request that makes one record with an id. The step fails when the
 * answer is not the wanted one or holds no id; then undefined comes back.
 * What the request may make is written down first (see change()).
 */
async function create(
  ctx: Ctx,
  s: Step,
  made: 'story' | 'place' | 'speaker' | 'user' | 'import',
  wanted: number,
  send: () => Promise<Reply>
): Promise<number | undefined> {
  let id: number | undefined;
  const reply = await change(ctx, made, send, (answer) => {
    id = idOf(at(answer.json, 'data', 'id'));
    return id !== undefined;
  });
  if (!s.expect(reply, wanted)) return undefined;
  if (id === undefined) {
    s.mismatch();
    return undefined;
  }
  return id;
}

/** What a run made before the story: the story needs them. */
export interface Built {
  place?: { id: number };
  speaker?: { id: number };
  story?: { id: number };
}

async function placeGroup(ctx: Ctx, built: Built): Promise<void> {
  const { report, state } = ctx;
  const made = await head(
    ctx,
    'content',
    'C10',
    'create a place',
    async (s) => {
      const id = await create(ctx, s, 'place', 201, () =>
        ctx.session().request('POST', '/v2/places', {
          // No coordinates yet: the place is in no list on the map.
          json: { name: named(ctx, 'Place'), latitude: null, longitude: null },
        })
      );
      if (id === undefined) return;
      state.created.places.push(id);
      built.place = { id };
    }
  );
  if (made.outcome !== 'ok' || !built.place) return;
  const place = built.place;
  const chain = new Chain(report);

  await chain.step(
    'C10',
    'add a photo and a name audio to the place',
    async (s) => {
      s.total(2);
      let missing = 0;
      const photo = await upload(
        ctx,
        s,
        `${state.runId}-place-photo.png`,
        'image/png',
        PNG_BYTES
      );
      if (
        !photo ||
        (await attach(ctx, s, photo, 'place', place.id, 'place_photo')) ===
          undefined
      )
        missing += 1;
      const audio = await upload(
        ctx,
        s,
        `${state.runId}-place-name.wav`,
        'audio/wav',
        wavBytes()
      );
      if (
        !audio ||
        (await attach(ctx, s, audio, 'place', place.id, 'place_name_audio')) ===
          undefined
      )
        missing += 1;
      if (missing) s.end.failed(missing);
    }
  );

  const edit = {
    name: named(ctx, 'Place edited'),
    description: `<p>${state.runId} edited place</p>`,
    typeOfPlace: 'landing',
    region: `${state.runId} region`,
    latitude: 6.8,
    longitude: -58.15,
  };
  await chain.step('C11', 'edit the place', async (s) => {
    const reply = await ctx
      .session()
      .request('PATCH', `/v2/places/${place.id}`, {
        json: edit,
      });
    s.expect(reply, 200);
  });
  await chain.step('C11', 'read the place back', async (s) => {
    const reply = await ctx.session().request('GET', `/v2/places/${place.id}`);
    if (!s.expect(reply, 200)) return;
    const data = at(reply.json, 'data');
    for (const [key, value] of Object.entries(edit))
      s.that(same(at(data, key), value));
    const photos = at(data, 'photos');
    s.that(Array.isArray(photos) && photos.length === 1);
    s.that(typeof at(data, 'placenameAudio', 'fileId') === 'string');
  });
}

async function speakerGroup(ctx: Ctx, built: Built): Promise<void> {
  const { report, state } = ctx;
  const made = await head(
    ctx,
    'content',
    'C20',
    'create a speaker',
    async (s) => {
      const id = await create(ctx, s, 'speaker', 201, () =>
        ctx.session().request('POST', '/v2/speakers', {
          json: {
            name: named(ctx, 'Speaker'),
            affiliation: `${state.runId} community`,
          },
        })
      );
      if (id === undefined) return;
      state.created.speakers.push(id);
      built.speaker = { id };
    }
  );
  if (made.outcome !== 'ok' || !built.speaker) return;
  const speaker = built.speaker;
  const chain = new Chain(report);

  await chain.step('C20', 'add a photo to the speaker', async (s) => {
    const photo = await upload(
      ctx,
      s,
      `${state.runId}-speaker-photo.png`,
      'image/png',
      PNG_BYTES
    );
    if (photo)
      await attach(ctx, s, photo, 'speaker', speaker.id, 'speaker_photo');
  });

  const edit = {
    name: named(ctx, 'Speaker edited'),
    affiliation: `${state.runId} community edited`,
    birthDate: '1950-05-06',
  };
  await chain.step('C20', 'edit the speaker', async (s) => {
    const reply = await ctx
      .session()
      .request('PATCH', `/v2/speakers/${speaker.id}`, {
        json: edit,
      });
    s.expect(reply, 200);
  });
  await chain.step('C20', 'read the speaker back', async (s) => {
    const reply = await ctx
      .session()
      .request('GET', `/v2/speakers/${speaker.id}`);
    if (!s.expect(reply, 200)) return;
    const data = at(reply.json, 'data');
    for (const [key, value] of Object.entries(edit))
      s.that(same(at(data, key), value));
    s.that(typeof at(data, 'photo', 'fileId') === 'string');
  });
}

async function storyGroup(ctx: Ctx, built: Built): Promise<void> {
  const { report, state } = ctx;
  const made = await head(
    ctx,
    'content',
    'C02',
    'create a story',
    async (s) => {
      const id = await create(ctx, s, 'story', 201, () =>
        ctx.session().request('POST', '/v2/stories', {
          json: {
            title: named(ctx, 'Story'),
            description: `<p>${state.runId} story</p>`,
            // Editors only: nobody else sees the story until its audience changes.
            visibility: 'editors',
            topic: `${state.runId} topic`,
            language: 'en',
            dateInterviewed: '2024-05-01T00:00:00.000Z',
          },
        })
      );
      if (id === undefined) return;
      state.created.stories.push(id);
      built.story = { id };
    }
  );
  if (made.outcome !== 'ok' || !built.story) return;
  const story = built.story;
  const chain = new Chain(report);

  const media: string[] = [];
  const attachments: number[] = [];
  await chain.step('C02', 'add two media files to the story', async (s) => {
    s.total(2);
    for (const [ordinal, name] of ['one', 'two'].entries()) {
      const fileId = await upload(
        ctx,
        s,
        `${state.runId}-story-${name}.png`,
        'image/png',
        PNG_BYTES
      );
      if (!fileId) continue;
      const attachment = await attach(
        ctx,
        s,
        fileId,
        'story',
        story.id,
        'story_media',
        ordinal
      );
      if (attachment !== undefined) {
        media.push(fileId);
        attachments.push(attachment);
      }
    }
    if (media.length < 2) s.end.failed(2 - media.length);
  });

  const url = `https://example.test/${state.runId}`;
  await chain.step('V16', 'add an external link to the story', async (s) => {
    const reply = await ctx
      .session()
      .request('POST', `/v2/stories/${story.id}/external-links`, {
        json: { url },
      });
    s.expect(reply, 201);
  });

  const edit: Record<string, unknown> = {
    title: named(ctx, 'Story edited'),
    description: `<p>${state.runId} edited story</p>`,
    topic: `${state.runId} topic edited`,
    language: 'pt',
    dateInterviewed: '2023-06-02T00:00:00.000Z',
  };
  const placeIds = built.place ? [built.place.id] : [];
  const speakerIds = built.speaker ? [built.speaker.id] : [];
  await chain.step('C03', 'change every field of the story', async (s) => {
    const reply = await ctx
      .session()
      .request('PATCH', `/v2/stories/${story.id}`, {
        json: {
          ...edit,
          ...(built.place ? { interviewLocationId: built.place.id } : {}),
          ...(built.speaker ? { interviewerId: built.speaker.id } : {}),
        },
      });
    s.expect(reply, 200);
  });
  await chain.step(
    'C03',
    'replace the places and speakers of the story',
    async (s) => {
      s.total(2);
      let bad = 0;
      const places = await ctx
        .session()
        .request('PUT', `/v2/stories/${story.id}/places`, {
          json: { placeIds },
        });
      if (!s.expect(places, 200)) bad += 1;
      const speakers = await ctx
        .session()
        .request('PUT', `/v2/stories/${story.id}/speakers`, {
          json: { speakerIds },
        });
      if (!s.expect(speakers, 200)) bad += 1;
      if (bad) s.end.failed(bad);
    }
  );
  await chain.step('C03', 'read the story back', async (s) => {
    const reply = await ctx.session().request('GET', `/v2/stories/${story.id}`);
    if (!s.expect(reply, 200)) return;
    const data = at(reply.json, 'data');
    for (const [key, value] of Object.entries(edit))
      s.that(same(at(data, key), value));
    const idsOf = (list: unknown): unknown =>
      Array.isArray(list) ? list.map((item) => object(item).id) : list;
    s.that(same(idsOf(at(data, 'places')), placeIds));
    s.that(same(idsOf(at(data, 'speakers')), speakerIds));
    const attached = at(data, 'attachments');
    s.that(
      Array.isArray(attached) &&
        same(
          attached.map((item) => object(item).fileId),
          media
        )
    );
    const links = at(data, 'externalMediaLinks');
    s.that(
      Array.isArray(links) && links.length === 1 && object(links[0]).url === url
    );
    s.that(at(data, 'visibility') === 'editors');
    // The interview place and person come back as records, not as ids.
    const location = at(data, 'interviewLocation');
    const interviewer = at(data, 'interviewer');
    s.that(
      built.place ? object(location).id === built.place.id : location == null
    );
    s.that(
      built.speaker
        ? object(interviewer).id === built.speaker.id
        : interviewer == null
    );
  });
  for (const [visibility, say] of [
    ['community', 'members'],
    ['public', 'public'],
  ] as const) {
    await chain.step('C03', `change the audience to ${say}`, async (s) => {
      const reply = await ctx
        .session()
        .request('PATCH', `/v2/stories/${story.id}`, {
          json: { visibility },
        });
      s.expect(reply, 200) &&
        s.that(at(reply.json, 'data', 'visibility') === visibility);
    });
  }
  await chain.step('C04', 'remove one medium', async (s) => {
    const first = attachments[0];
    if (first === undefined) return s.mismatch();
    const reply = await ctx
      .session()
      .request('DELETE', `/v2/attachments/${first}`);
    s.expect(reply, 204);
  });
  await chain.step('C04', 'read the story back again', async (s) => {
    const reply = await ctx.session().request('GET', `/v2/stories/${story.id}`);
    if (!s.expect(reply, 200)) return;
    const left = at(reply.json, 'data', 'attachments');
    s.that(
      Array.isArray(left) &&
        left.length === 1 &&
        object(left[0]).fileId === (media[1] ?? null)
    );
  });

  // The end of the day: the person deletes what they made.
  await chain.step('C06', 'delete the story', async (s) => {
    await removeRecord(ctx, s, 'stories', story.id);
  });
  if (built.speaker)
    await chain.step('C22', 'delete the speaker', async (s) => {
      await removeRecord(ctx, s, 'speakers', built.speaker!.id);
    });
  if (built.place)
    await chain.step('C14', 'delete the place', async (s) => {
      await removeRecord(ctx, s, 'places', built.place!.id);
    });
  await chain.step(
    'V18',
    'clear the files of this run out of storage',
    async (s) => {
      const files = [...state.created.files];
      s.total(files.length);
      let good = 0;
      for (const fileId of files) {
        s.check();
        if (await removeFile(ctx, s, fileId)) good += 1;
      }
      if (good < files.length) s.end.failed(files.length - good);
      else s.count(good, files.length);
    }
  );
}

async function importGroup(ctx: Ctx): Promise<void> {
  const { report, state } = ctx;
  const dailyLimit = (reply: { status: number; json: unknown }): boolean =>
    reply.status === 429 && at(reply.json, 'code') === 'd1_daily_import_limit';
  let manifest: number | undefined;
  const made = await head(
    ctx,
    'content',
    'C30',
    'import places from a csv file',
    async (s) => {
      const csv = new TextEncoder().encode(
        `name,region\n${state.runId} Import one,${state.runId} region\n${state.runId} Import two,\n`
      );
      let id: number | undefined;
      const reply = await change(
        ctx,
        'import',
        () =>
          ctx.session().request('POST', '/v2/imports/preview', {
            form: multipart(
              { kind: 'places' },
              { name: `${state.runId}.csv`, type: 'text/csv', bytes: csv }
            ),
          }),
        (answer) => {
          id = idOf(at(answer.json, 'data', 'id'));
          return id !== undefined;
        }
      );
      // D1 allows one committed import a day for the whole database.
      if (dailyLimit(reply))
        return s.end.notPossible('the daily import limit of this target');
      if (!s.expect(reply, [200, 201])) return;
      if (id === undefined) {
        s.mismatch();
        return;
      }
      manifest = id;
      state.created.imports.push(manifest);
    }
  );
  if (made.outcome !== 'ok' || manifest === undefined) return;
  const chain = new Chain(report);

  await chain.step('C32', 'read the preview', async (s) => {
    const reply = await ctx.session().request('GET', `/v2/imports/${manifest}`);
    s.expect(reply, 200) &&
      s.that(at(reply.json, 'data', 'status') === 'previewed');
  });
  await chain.step('C31', 'commit the places import', async (s) => {
    // The places the import makes carry the run id, and they may be there
    // after any answer but a refusal: what this may make stays open until
    // the places were found, or the cleanup has looked for them.
    const reply = await change(
      ctx,
      'place',
      () => ctx.session().request('POST', `/v2/imports/${manifest}/commit`, {}),
      () => false
    );
    if (dailyLimit(reply))
      return s.end.notPossible('the daily import limit of this target');
    s.expect(reply, [200, 201]);
  });
  let imported: number[] = [];
  await chain.step('C31', 'find the imported places', async (s) => {
    const all = await pagesOf(
      s,
      ctx.session(),
      `/v2/places?search=${encodeURIComponent(state.runId)}`
    );
    if (!all.ok) return s.end.failed();
    // Only what carries the run id is this run's: a search may answer more.
    const known = new Set(state.created.places);
    const found = all.rows
      .filter(
        (row) =>
          typeof row.name === 'string' && row.name.startsWith(state.runId)
      )
      .map((row) => row.id)
      .filter((id): id is number => idOf(id) !== undefined);
    for (const id of found)
      if (!state.created.places.includes(id)) state.created.places.push(id);
    // The import made two. A place of the run itself that is still there
    // (a step before failed) is not one of them.
    imported = found.filter((id) => !known.has(id));
    // The list answered to the end, and a writer sees every place: what the
    // commit may have made is found here, or is not there.
    state.open = state.open.filter((entry) => entry.made !== 'place');
    s.count(imported.length, 2);
    if (imported.length !== 2) s.end.failed();
  });
  await chain.step('C14', 'delete the imported places', async (s) => {
    s.total(imported.length);
    let good = 0;
    for (const id of imported) {
      s.check();
      if (await removeRecord(ctx, s, 'places', id)) good += 1;
    }
    if (good < imported.length) s.end.failed(imported.length - good);
    else s.count(good, imported.length);
  });
  await chain.step('C32', 'read the list of imports', async (s) => {
    const all = await pagesOf(s, ctx.session(), '/v2/imports');
    if (!all.ok) return s.end.failed();
    s.list('import', all.rows.length, all.pages);
  });
}

async function userGroup(ctx: Ctx): Promise<void> {
  const { report, state } = ctx;
  let user: { id: number; disabled: boolean } | undefined;
  const made = await head(ctx, 'admin', 'D02', 'create a user', async (s) => {
    const id = await create(ctx, s, 'user', 201, () =>
      ctx.session().request('POST', '/v2/users', {
        json: {
          username: `${state.runId}-user`,
          displayName: named(ctx, 'user'),
          role: 'viewer',
        },
      })
    );
    if (id === undefined) return;
    user = { id, disabled: false };
    state.created.users.push(user);
  });
  if (made.outcome !== 'ok' || !user) return;
  const account = user;
  const chain = new Chain(report);

  await chain.step('V10', 'issue a one-time code for the user', async (s) => {
    // The code is shown once; it is never printed.
    const reply = await ctx
      .session()
      .request('POST', `/v2/users/${account.id}/login-codes`, {});
    s.expect(reply, 201);
  });
  await chain.step('D03', 'read the user back', async (s) => {
    const reply = await ctx.session().request('GET', `/v2/users/${account.id}`);
    s.expect(reply, 200) &&
      s.that(at(reply.json, 'data', 'role') === 'viewer') &&
      s.that(at(reply.json, 'data', 'status') === 'active');
  });
  await chain.step('D04', 'change the role of the user', async (s) => {
    const reply = await ctx
      .session()
      .request('PATCH', `/v2/users/${account.id}`, {
        json: { role: 'editor' },
      });
    s.expect(reply, 200) && s.that(at(reply.json, 'data', 'role') === 'editor');
  });
  await chain.step('D05', 'disable the user', async (s) => {
    if (await disableUser(ctx, s, account)) account.disabled = true;
  });
}

/** What `PUT /v2/community/map-config` overwrites: sent back as stored. */
const MAP_KEYS = [
  'styleUrl',
  'basemapStyle',
  'centerLatitude',
  'centerLongitude',
  'southWestLatitude',
  'southWestLongitude',
  'northEastLatitude',
  'northEastLongitude',
  'zoom',
  'pitch',
  'bearing',
  'threeDimensional',
  'projection',
  'staticMapFileId',
] as const;

async function settingsGroup(
  ctx: Ctx,
  mapConfig: Row | null,
  community: Row
): Promise<void> {
  const { report } = ctx;
  const map = await head(
    ctx,
    'admin',
    'D06',
    'save the map settings',
    async (s) => {
      if (!mapConfig) return s.end.notPossible('no map settings saved yet');
      // A save writes every field it names and keeps the Mapbox and Protomaps
      // fields it does not: so the stored values go back, and the provider
      // fields (which may be keys) are left out.
      const body = Object.fromEntries(
        MAP_KEYS.map((key) => [key, mapConfig[key] ?? null])
      );
      const reply = await ctx
        .session()
        .request('PUT', '/v2/community/map-config', {
          json: body,
        });
      s.expect(reply, 200);
    }
  );
  if (reasonFor(ctx, 'admin') === undefined)
    await Chain.after(report, map).step(
      'D06',
      'read the map settings back',
      async (s) => {
        const reply = await ctx
          .session()
          .request('GET', '/v2/community/map-config');
        if (!s.expect(reply, 200) || !mapConfig) return;
        const after = { ...object(at(reply.json, 'data')) };
        const before = { ...mapConfig };
        delete after.updatedAt;
        delete before.updatedAt;
        s.that(same(after, before));
      }
    );

  const saved = await head(
    ctx,
    'admin',
    'D08',
    'save the community settings',
    async (s) => {
      // The visibility is not sent: this run never changes it.
      const body: Record<string, string | null> = {};
      for (const key of ['name', 'description', 'locale', 'country'] as const) {
        const value = community[key];
        // A migrated value that is empty or has outer spaces is not sent: the
        // API would store it in another form, which is a change of real data.
        if (
          value === null ||
          (typeof value === 'string' && value !== '' && value === value.trim())
        )
          body[key] = value;
      }
      if (Object.keys(body).length === 0) return s.mismatch();
      const reply = await ctx.session().request('PATCH', '/v2/community', {
        json: body,
      });
      s.expect(reply, 200);
    }
  );
  if (reasonFor(ctx, 'admin') === undefined)
    await Chain.after(report, saved).step(
      'D08',
      'read the community settings back',
      async (s) => {
        const reply = await ctx.session().request('GET', '/v2/community');
        if (!s.expect(reply, 200)) return;
        const after = object(at(reply.json, 'data'));
        for (const key of ['name', 'description', 'locale', 'country'] as const)
          s.that(same(after[key], community[key]));
      }
    );
}

async function profileGroup(ctx: Ctx): Promise<void> {
  const { report, state } = ctx;
  const changed = named(ctx, 'name');
  const made = await head(
    ctx,
    'own',
    'B02',
    'change the display name',
    async (s) => {
      const now = await readDisplayName(ctx, s);
      if (now === undefined) return;
      // A name the API would not give back as it is is not changed at all.
      if (!keepsDisplayName(now))
        return s.end.notPossible(
          'the api would not store the display name back as it is'
        );
      state.originalDisplayName = now;
      // From here the name may be the one of the run, whatever comes back.
      state.displayNameChanged = true;
      const reply = await ctx.session().request('PATCH', '/v2/auth/me', {
        json: { displayName: changed },
      });
      // A refusal says the name is not changed; any other answer is not the
      // last word (a 5xx, or no answer: the request may have been stored).
      if (reply.status >= 400 && reply.status < 500)
        state.displayNameChanged = false;
      if (!s.expect(reply, 200)) return;
    }
  );
  if (made.outcome !== 'ok') return;
  const chain = new Chain(report);

  await chain.step('B02', 'read the profile back', async (s) => {
    const reply = await ctx.session().request('GET', '/v2/auth/me');
    s.expect(reply, 200) &&
      s.that(at(reply.json, 'user', 'displayName') === changed);
  });
  await chain.step('B02', 'put the display name back', async (s) => {
    await sendDisplayNameBack(ctx, s);
  });
}

async function passwordGroup(ctx: Ctx): Promise<void> {
  const { report, state } = ctx;
  const made = await head(
    ctx,
    'own',
    'B04',
    'change the password',
    async (s) => {
      // Kept before the request goes out: the account may get this one,
      // whatever comes back, and it is the only way in then.
      state.random = randomPassword();
      await changePassword(ctx, s, state.random);
    }
  );
  if (made.outcome !== 'ok') return;
  const chain = new Chain(report);

  await chain.step('A06', 'sign in with the new password', async (s) => {
    if ((await signInNew(ctx, s, state.password)) === 'in') return;
    // The new password did not sign in: which one the account has is open.
    passwordUnknown(ctx);
  });
  await chain.step('B04', 'put the password back', async (s) => {
    await sendPasswordBack(ctx, s);
  });
  await chain.step('A06', 'sign in with the typed password', async (s) => {
    if ((await signInNew(ctx, s, ctx.typedPassword)) === 'in') return;
    // The typed password did not sign in: the account may still have the
    // random one. The cleanup finds out (passwordTouched stays).
    passwordUnknown(ctx);
  });
}

export async function writePhase(
  ctx: Ctx,
  mapConfig: Row | null,
  community: Row
): Promise<void> {
  const built: Built = {};
  await placeGroup(ctx, built);
  await speakerGroup(ctx, built);
  await storyGroup(ctx, built);
  await importGroup(ctx);
  await userGroup(ctx);
  await settingsGroup(ctx, mapConfig, community);
  await profileGroup(ctx);
  await passwordGroup(ctx);
}
