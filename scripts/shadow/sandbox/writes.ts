/**
 * Does the same writes in V1, through its pages and forms, and in V2, through
 * its signed-in API (#433). Run by "sandbox.sh writes", in the V2 container:
 *
 *   tsx scripts/shadow/sandbox/writes.ts run PLAN_FILE
 *   tsx scripts/shadow/sandbox/writes.ts fault PLAN_FILE none|field|link|file
 *
 * The two addresses are fixed: they exist only on the sandbox's own network, so
 * this can never write to another V1 or V2.
 *
 * Output holds the names of the actions and statuses, never a text of an answer.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import Database from 'better-sqlite3';
import { Pool } from 'pg';
import {
  rawUpload,
  wavBytes,
  type Actor,
  type Reply,
} from '../../walkthrough/client.js';
import { isLoginPage, LayoutError, localPath } from '../v1-pages.js';
import { pageToken, V1Form, type FormFile } from '../v1-forms.js';
import {
  storyVisibilityToPhysical,
  type StoryVisibility,
} from '../../../src/policy/canonical-state.js';
import { planTransform } from '../../../src/migration/v2/plan.js';
import type {
  SourceRow,
  VerifiedBundle,
} from '../../../src/migration/v2/bundle-reader.js';
import { sanitizeDescriptionForMigration } from '../../../src/shared/utils/safe-description.js';
import {
  attemptOn,
  idList,
  labelOf,
  NAME_PREFIX,
  notAsSent,
  seenChanges,
  type Action,
  type Outcome,
  type Plan,
  type Row,
  type Snapshot,
} from '../writes.js';
import { accounts, newActor, signInV1, signInV2 } from './accounts.js';

const V1 = 'http://proxy:3000';
const V2 = 'http://proxy:3001';
const REGION_OF_PLACE_A = 'Norte';

type Kind = 'stories' | 'places' | 'speakers';
const ONE = { stories: 'story', places: 'place', speakers: 'speaker' } as const;

/** Thrown with a status or a code only. */
class Failure extends Error {}

interface Result {
  outcome: Outcome;
  note?: string;
  id?: number;
}
const done = (id?: number): Result => ({ outcome: 'done', id });

// ---- files ----------------------------------------------------------------

const files: Record<string, string> = {};
const remember = (alias: string, file: FormFile) => {
  files[createHash('sha256').update(file.bytes).digest('hex')] = alias;
  // V1 stores this checksum.
  files[createHash('md5').update(file.bytes).digest('base64')] = alias;
  return file;
};

/** A real 8 by 8 PNG of one colour; each number gives other bytes. */
function png(alias: string, colour: number): FormFile {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(8, 0);
  head.writeUInt32BE(8, 4);
  head.set([8, 2], 8);
  const row = Buffer.from([0, ...Array(8).fill([colour, 90, 160]).flat()]);
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(Buffer.concat(Array(8).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return remember(alias, {
    name: alias + '.png',
    type: 'image/png',
    bytes: new Uint8Array(bytes),
  });
}

const photoOfPlaceA = () => png('photo-of-place-a', 30);

const sound = (alias: string): FormFile => {
  const bytes = new Uint8Array([...wavBytes(), ...Array(800).fill(128)]);
  new DataView(bytes.buffer).setUint32(4, 836, true);
  new DataView(bytes.buffer).setUint32(40, 800, true);
  return remember(alias, { name: alias + '.wav', type: 'audio/wav', bytes });
};

// ---- V1 -------------------------------------------------------------------

/** V1 sends a role that may not do this, or a missing record, to /member. */
function v1Refusal(reply: Reply): Result | undefined {
  const to = localPath(reply.headers.get('location') ?? '');
  if (reply.status === 302 && to === '/member')
    return { outcome: 'refused', note: 'V1 302' };
  if (reply.status === 302 && to === '/login')
    throw new Failure('V1 signed out');
  if (![200, 302].includes(reply.status))
    throw new Failure('V1 ' + reply.status);
  return undefined;
}

async function v1Page(actor: Actor, path: string): Promise<string> {
  const reply = await actor.call('GET', '/en/member' + path);
  if (reply.status !== 200) throw new Failure('V1 page ' + reply.status);
  if (isLoginPage(reply.text) && !path.startsWith('/users'))
    throw new Failure('V1 signed out');
  return reply.text;
}

/** Fills in the form of a page and sends it, as a browser would. */
async function v1Submit(
  actor: Actor,
  path: string,
  field: string,
  fill: (form: V1Form) => void
): Promise<Result> {
  const form = V1Form.read(await v1Page(actor, path), field);
  fill(form);
  return v1Saved(await actor.call('POST', form.action, form.body()));
}

function v1Saved(reply: Reply): Result {
  const refused = v1Refusal(reply);
  if (refused) return refused;
  const saved = /^\/member\/[a-z]+\/(\d+)$/.exec(
    localPath(reply.headers.get('location') ?? '') ?? ''
  );
  if (reply.status === 302 && saved) return done(Number(saved[1]));
  // A form that V1 does not accept comes back with 200 and its errors.
  if (reply.status === 200 && reply.text.includes('class="errors"'))
    return { outcome: 'invalid', note: 'V1 form errors' };
  throw new Failure('V1 unclear answer ' + reply.status);
}

/** What the "Delete" link sends, and any write by a role without the form. */
async function v1Send(
  actor: Actor,
  path: string,
  fields: Record<string, string>
): Promise<Reply> {
  const token = pageToken(await v1Page(actor, '/stories'));
  return actor.call('POST', '/en/member' + path, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    rawBody: new TextEncoder().encode(
      new URLSearchParams({ authenticity_token: token, ...fields }).toString()
    ),
  });
}

async function v1Delete(actor: Actor, kind: Kind, id: number): Promise<Result> {
  const reply = await v1Send(actor, `/${kind}/${id}`, { _method: 'delete' });
  const refused = v1Refusal(reply);
  if (refused) return refused;
  if (localPath(reply.headers.get('location') ?? '') !== '/member/' + kind)
    throw new Failure('V1 unclear answer ' + reply.status);
  return done();
}

// ---- V2 -------------------------------------------------------------------

function v2Result(reply: Reply): Result {
  const { status } = reply;
  const data = (reply.json as { data?: { id?: unknown } } | null)?.data;
  if (status === 200 || status === 201 || status === 204)
    return done(typeof data?.id === 'number' ? data.id : undefined);
  const note = 'V2 ' + status;
  if (status === 403 || status === 404) return { outcome: 'refused', note };
  if ([400, 409, 422].includes(status)) return { outcome: 'invalid', note };
  throw new Failure(note);
}

const v2Json = async (
  actor: Actor,
  method: string,
  path: string,
  json?: unknown
) => v2Result(await actor.call(method, '/v2' + path, json ? { json } : {}));

/** Sends a file and attaches it to a row: two requests, as V2 clients do. */
async function v2Upload(
  actor: Actor,
  role: string,
  ownerType: string,
  ownerId: number,
  file: FormFile
): Promise<void> {
  const { path, ...request } = rawUpload({}, file);
  const sent = await actor.call('POST', path, request);
  if (sent.status !== 201) throw new Failure('V2 upload ' + sent.status);
  const { data } = sent.json as { data: { id: string } };
  const { outcome, note } = await v2Json(actor, 'POST', '/attachments', {
    fileId: data.id,
    ownerType,
    ownerId,
    role,
  });
  if (outcome !== 'done') throw new Failure('attachment ' + note);
}

/** Saves a row and then sends its files, as V2 clients do. */
async function v2Save(
  actor: Actor,
  kind: Kind,
  id: number | undefined,
  json: unknown,
  uploads: [role: string, file: FormFile][] = []
): Promise<Result> {
  const result = await (id === undefined
    ? v2Json(actor, 'POST', '/' + kind, json)
    : v2Json(actor, 'PATCH', `/${kind}/${id}`, json));
  if (result.outcome !== 'done') return result;
  const saved = id ?? result.id;
  if (saved === undefined) throw new Failure('V2 answer without an id');
  for (const [role, file] of uploads)
    await v2Upload(actor, role, ONE[kind], saved, file);
  return done(saved);
}

// ---- what each database holds ----------------------------------------------

const v1Database = new Pool({
  connectionString: 'postgresql://postgres@db:5432/terrastories',
});
const v2Database = () =>
  new Database('/tmp/data/v2.sqlite', { readonly: true });

/** V1's tables under the names of V2. */
const V1_TABLES = {
  stories: 'SELECT * FROM stories',
  places: 'SELECT * FROM places',
  speakers: 'SELECT * FROM speakers',
  users: 'SELECT *, encrypted_password AS password_hash FROM users',
  story_places: 'SELECT * FROM places_stories',
  story_speakers: 'SELECT * FROM speaker_stories',
  attachments: `
    SELECT a.id, a.blob_id AS file_id, b.checksum,
      CASE WHEN m.id IS NULL THEN lower(a.record_type) ELSE 'story' END AS owner_type,
      COALESCE(m.story_id, a.record_id) AS owner_id,
      CASE WHEN m.id IS NULL THEN lower(a.record_type) || '_' || a.name
        ELSE 'story_media' END AS role
    FROM active_storage_attachments a
    JOIN active_storage_blobs b ON b.id = a.blob_id
    LEFT JOIN media m ON a.record_type = 'Media' AND m.id = a.record_id`,
};

async function v1Tables(): Promise<Snapshot['tables']> {
  const tables: Snapshot['tables'] = {};
  for (const [name, query] of Object.entries(V1_TABLES)) {
    const { rows } = await v1Database.query<Record<string, unknown>>(query);
    tables[name] = rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => [
          column,
          value === null
            ? null
            : column === 'id' || column.endsWith('_id')
              ? Number(value)
              : value instanceof Date
                ? value.toISOString()
                : String(value),
        ])
      )
    );
  }
  return tables;
}

/** V1's rows as the migration would write them now, without files. */
async function v1Migrated(): Promise<Snapshot['tables']> {
  const rows: Record<string, SourceRow[]> = {};
  for (const table of [
    'communities',
    'users',
    'places',
    'speakers',
    'stories',
    'places_stories',
    'speaker_stories',
  ])
    rows[table] = (
      await v1Database.query<SourceRow>({
        text: `SELECT * FROM ${table}`,
        // The text of the database, as in a capture.
        types: { getTypeParser: () => (value: string) => value },
      })
    ).rows;
  const bundle = {
    manifest: { complete: true, tables: {}, blobs: [] },
    tableNames: Object.keys(rows),
    rows: (table: string) => rows[table] ?? [],
  } as unknown as VerifiedBundle;
  return planTransform(bundle, { includeSystemUsers: true }).canonical;
}

function v2Tables(): Snapshot['tables'] {
  const db = v2Database();
  try {
    return Object.fromEntries(
      Object.keys(V1_TABLES).map((name) => [
        name,
        db
          .prepare(
            name === 'attachments'
              ? 'SELECT a.*, f.checksum FROM attachments a LEFT JOIN files f ON f.id = a.file_id'
              : `SELECT * FROM ${name}`
          )
          .all() as Row[],
      ])
    );
  } finally {
    db.close();
  }
}

// ---- the same action on both sides ----------------------------------------

const plan: Plan & {
  files: Record<string, string>;
  ids: Record<string, { v1: number; v2: number }>;
} = { start: Date.now(), actions: [], files, ids: {} };

async function attempt(side: () => Promise<Result>): Promise<Result> {
  try {
    return await side();
  } catch (error) {
    // Other messages could hold part of an answer.
    const note =
      error instanceof Failure
        ? error.message
        : error instanceof LayoutError
          ? 'V1 layout: ' + error.message
          : 'no answer: ' + (error as Error).name;
    return { outcome: 'failed', note };
  }
}

type About = Pick<Action, 'effect' | 'rows' | 'later' | 'also' | 'mustRefuse'>;
/** What the action sends for its first row, in the columns of V2. */
type Sent = (
  side: 'v1' | 'v2',
  /** The id of a row that the action itself may have made. */
  idOf: (label: string) => number
) => Row;

async function act(
  name: string,
  about: About,
  sent: Sent | undefined,
  v1: () => Promise<Result>,
  v2: () => Promise<Result>
): Promise<{ v1: number; v2: number }> {
  const before = { v1: await v1Tables(), v2: v2Tables() };
  const [a, b] = [await attempt(v1), await attempt(v2)];
  const after = { v1: await v1Tables(), v2: v2Tables() };
  const seen = {
    v1: seenChanges(before.v1, after.v1, files),
    v2: seenChanges(before.v2, after.v2, files),
  };
  for (const [side, { outcome }] of [
    ['v1', a],
    ['v2', b],
  ] as const) {
    if (!sent || outcome !== 'done') continue;
    const tables = side === 'v1' ? await v1Migrated() : after.v2;
    const idOf = (label: string) => {
      const table = label.slice(0, label.indexOf(' '));
      const row = tables[table]?.find(
        (r) => labelOf(table, r, tables) === label
      );
      return Number(row?.id ?? 0);
    };
    seen[side].notAsSent = notAsSent(tables, about.rows[0]!, sent(side, idOf));
  }
  const note = [a.note, b.note].filter(Boolean).join('; ');
  plan.actions.push({
    name,
    v1: a.outcome,
    v2: b.outcome,
    ...(note && !about.mustRefuse ? { note } : {}),
    ...about,
    seen,
  });
  // 0 is no id: a later action on this row then fails on that side.
  return { v1: a.id ?? 0, v2: b.id ?? 0 };
}

const nameOf = (alias: string) => NAME_PREFIX + alias;
/** Both sides keep a description as the migration writes it. */
const html = (raw: string) => sanitizeDescriptionForMigration(raw).html;
const text = (word: string) => `${word}: linha um\nlinha "dois" & três`;

interface Speaker {
  alias: string;
  community: string;
  born: string;
  /** The id of a place that was there before the writes. */
  birthplace: number;
  photo?: FormFile;
}
const fillSpeaker = (s: Speaker) => (form: V1Form) => {
  form
    .fill('speaker[name]', nameOf(s.alias))
    .fill('speaker[speaker_community]', s.community)
    .fill('speaker[birthdate]', s.born)
    .fill('speaker[birthplace_id]', String(s.birthplace));
  if (s.photo) form.attach('speaker[photo]', s.photo);
};
const v2Speaker = (s: Speaker) => ({
  name: nameOf(s.alias),
  affiliation: s.community,
  birthDate: s.born,
  birthplaceId: s.birthplace,
});
const sentSpeaker =
  (s: Speaker): Sent =>
  () => ({
    affiliation: s.community,
    birth_date: s.born,
    birthplace_id: s.birthplace,
  });

interface Place {
  alias: string;
  type: string;
  region: string;
  lat: string;
  long: string;
  photo?: FormFile;
  audio?: FormFile;
}
const fillPlace = (p: Place) => (form: V1Form) => {
  form
    .fill('place[name]', nameOf(p.alias))
    .fill('place[description]', text(p.alias))
    .fill('place[type_of_place]', p.type)
    .fill('place[region]', p.region)
    .fill('place[lat]', p.lat)
    .fill('place[long]', p.long);
  if (p.photo) form.attach('place[photo]', p.photo);
  if (p.audio) form.attach('place[name_audio]', p.audio);
};
const v2Place = (p: Place) => ({
  name: nameOf(p.alias),
  description: text(p.alias),
  typeOfPlace: p.type,
  region: p.region,
  latitude: Number(p.lat),
  longitude: Number(p.long),
});
const sentPlace =
  (p: Place): Sent =>
  () => ({
    description: html(text(p.alias)),
    type_of_place: p.type,
    region: p.region,
    latitude: Number(p.lat),
    longitude: Number(p.long),
  });

interface Ids {
  v1: number;
  v2: number;
}
const both = (id: number): Ids => ({ v1: id, v2: id });
interface Story {
  alias: string;
  topic: string;
  language: string;
  date: string;
  audience: ['anonymous' | 'user_only' | 'editor_only', StoryVisibility];
  /** In the order of the page: V1 stores the ticked boxes in that order. */
  places: Ids[];
  speakers: Ids[];
  location: Ids;
  interviewer: Ids;
  media?: FormFile;
}
const privacyOf = (audience: StoryVisibility) =>
  storyVisibilityToPhysical(audience).privacyLevel;
const fillStory = (s: Story) => (form: V1Form) => {
  form
    .fill('story[title]', nameOf(s.alias))
    .fill('story[desc]', text(s.alias))
    .fill('story[topic]', s.topic)
    .fill('story[language]', s.language)
    .fill('story[date_interviewed]', s.date)
    .fill('story[permission_level]', s.audience[0])
    .fill('story[interview_location_id]', String(s.location.v1))
    .fill('story[interviewer_id]', String(s.interviewer.v1))
    .tick(
      'story[place_ids][]',
      s.places.map((p) => String(p.v1))
    )
    .tick(
      'story[speaker_ids][]',
      s.speakers.map((p) => String(p.v1))
    );
  if (s.media) form.attach('story[media][]', s.media);
};
const v2Story = (s: Story) => ({
  title: nameOf(s.alias),
  description: text(s.alias),
  topic: s.topic,
  language: s.language,
  dateInterviewed: s.date + 'T00:00:00Z',
  visibility: s.audience[1],
  interviewLocationId: s.location.v2,
  interviewerId: s.interviewer.v2,
});
const sentStory =
  (s: Story): Sent =>
  (side) => ({
    description: html(text(s.alias)),
    topic: s.topic,
    language: s.language,
    date_interviewed: Date.parse(s.date),
    privacy_level: privacyOf(s.audience[1]),
    interview_location_id: s.location[side],
    interviewer_id: s.interviewer[side],
    place_ids: idList(s.places.map((p) => p[side])),
    speaker_ids: idList(s.speakers.map((p) => p[side])),
  });

async function v2SaveStory(actor: Actor, id: number | undefined, s: Story) {
  const placeIds = s.places.map((p) => p.v2);
  const speakerIds = s.speakers.map((p) => p.v2);
  const media: [string, FormFile][] = s.media ? [['story_media', s.media]] : [];
  if (id === undefined)
    return v2Save(
      actor,
      'stories',
      id,
      { ...v2Story(s), placeIds, speakerIds },
      media
    );
  const saved = await v2Save(actor, 'stories', id, v2Story(s), media);
  for (const [part, json] of [
    ['places', { placeIds }],
    ['speakers', { speakerIds }],
  ] as const) {
    const { outcome, note } = await v2Json(
      actor,
      'PUT',
      `/stories/${id}/${part}`,
      json
    );
    if (outcome !== 'done') throw new Failure(part + ' ' + note);
  }
  return saved;
}

// ---- CSV import -----------------------------------------------------------

const csvText = (rows: string[][]) =>
  rows
    .map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(','))
    .join('\n') + '\n';

const csv = (kind: Kind, rows: string[][]): FormFile => {
  const bytes = new TextEncoder().encode(csvText(rows));
  // The first name is the row that the import is about.
  return remember('csv-of-' + rows[1]![0]!.slice(NAME_PREFIX.length), {
    name: kind + '.csv',
    type: 'text/csv',
    bytes,
  });
};

/** V1 field names; V2 is told which of its fields each one is. */
const V2_FIELD: Record<Kind, Record<string, string>> = {
  places: {
    name: 'name',
    type_of_place: 'typeOfPlace',
    description: 'description',
    region: 'region',
    lat: 'latitude',
    long: 'longitude',
  },
  speakers: {
    name: 'name',
    speaker_community: 'affiliation',
    birthdate: 'birthDate',
    birthplace_id: 'birthplaceName',
  },
  stories: {
    title: 'title',
    desc: 'description',
    language: 'language',
    topic: 'topic',
    date_interviewed: 'dateInterviewed',
    permission_level: 'visibility',
    interview_location_id: 'interviewLocationName',
    interviewer_id: 'interviewerName',
    speakers: 'speakerNames',
    places: 'placeNames',
  },
};

async function v1Import(
  actor: Actor,
  kind: Kind,
  rows: string[][]
): Promise<Result> {
  const page = await v1Page(actor, '/import');
  const file = csv(kind, rows);
  const form = V1Form.read(page, kind + '_csv').attach(kind + '_csv', file);
  // The page sends the file for a preview when it is chosen, and shows a list
  // of the columns for each field of V1. The page guesses by position, so the
  // person picks: here the column of the same name, or none.
  const ask = new FormData();
  ask.append(
    'file',
    new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.type }),
    file.name
  );
  ask.append('model', ONE[kind]);
  const preview = await actor.call('POST', '/en/member/import/preview', {
    form: ask,
    headers: { 'x-csrf-token': pageToken(page) },
  });
  const offered = (preview.json as { headers?: unknown } | null)?.headers;
  if (preview.status !== 200 || typeof offered !== 'string')
    throw new Failure('V1 import preview ' + preview.status);
  const field = (header: string) => `${ONE[kind]}_headers[${header}]`;
  const lists = V1Form.read(`<form>${offered}</form>`, field(rows[0]![0]!));
  for (const [name] of lists.fields())
    lists.fill(name, rows[0]!.find((header) => field(header) === name) ?? '');
  const headers = lists.fields();
  if (headers.filter(([, value]) => value !== '').length !== rows[0]!.length)
    throw new Failure('V1 offers no field for a column');
  const reply = await actor.call('POST', form.action, form.body(headers));
  const refused = v1Refusal(reply);
  if (refused) return refused;
  const count = /Successfully imported (\d+)/.exec(reply.text);
  if (reply.status !== 200 || !count)
    throw new Failure('V1 unclear answer ' + reply.status);
  if (Number(count[1]) === 0)
    return { outcome: 'invalid', note: 'V1 imported 0' };
  return done();
}

async function v2Import(
  actor: Actor,
  kind: Kind,
  rows: string[][]
): Promise<Result> {
  const form = new FormData();
  form.append('kind', kind);
  form.append(
    'mappings',
    JSON.stringify(
      Object.fromEntries(
        rows[0]!.map((header) => [V2_FIELD[kind][header]!, header])
      )
    )
  );
  form.append('duplicateStrategy', 'skip');
  form.append('listDelimiter', ',');
  // V1 reads every permission_level that is not blank as "members".
  if (kind === 'stories')
    form.append('audienceMapping', JSON.stringify({ members: 'community' }));
  const { name, type, bytes } = csv(kind, rows);
  form.append(
    'file',
    new Blob([bytes as Uint8Array<ArrayBuffer>], { type }),
    name
  );
  const preview = await actor.call('POST', '/v2/imports/preview', { form });
  const read = v2Result(preview);
  if (read.outcome !== 'done') return { ...read, note: 'preview ' + read.note };
  if (read.id === undefined) throw new Failure('V2 preview without an id');
  const commit = v2Result(
    await actor.call('POST', `/v2/imports/${read.id}/commit`)
  );
  return commit.outcome === 'done'
    ? done()
    : { ...commit, note: 'commit ' + commit.note };
}

// ---- the writes -----------------------------------------------------------

async function sessions(username: string): Promise<{ v1: Actor; v2: Actor }> {
  const account = accounts.find((a) => a.username === username)!;
  const actors = { v1: newActor(V1, account), v2: newActor(V2, account) };
  await signInV1(actors.v1, account);
  await signInV2(actors.v2, account);
  return actors;
}

async function writes(): Promise<void> {
  const editor = await sessions('editor_rio');
  const admin = await sessions('admin_rio');
  const member = await sessions('member_rio');

  const create = <T extends { alias: string }>(
    kind: Kind,
    item: T,
    fill: (item: T) => (form: V1Form) => void,
    sent: (item: T) => Sent,
    save: (item: T) => Promise<Result>,
    adds: string[],
    later?: true
  ) =>
    act(
      `create ${ONE[kind]} ${item.alias}`,
      {
        effect: 'added',
        rows: [`${kind} new:${item.alias}`, ...adds],
        ...(later ? { later } : {}),
      },
      sent(item),
      () =>
        v1Submit(
          editor.v1,
          `/${kind}/new`,
          `${ONE[kind]}[${kind === 'stories' ? 'title' : 'name'}]`,
          fill(item)
        ),
      () => save(item)
    );
  const change = <T extends { alias: string }>(
    kind: Kind,
    id: Ids,
    item: T,
    fill: (item: T) => (form: V1Form) => void,
    sent: (item: T) => Sent,
    save: (id: number, item: T) => Promise<Result>,
    adds: string[],
    /** The name before the edit: the links that it replaces still carry it. */
    was?: string
  ) =>
    act(
      `edit ${ONE[kind]} ${item.alias}`,
      {
        effect: 'changed',
        rows: [`${kind} new:${item.alias}`, ...adds],
        ...(was ? { also: [`${kind} new:${was}`] } : {}),
      },
      sent(item),
      () =>
        v1Submit(
          editor.v1,
          `/${kind}/${id.v1}/edit`,
          `${ONE[kind]}[${kind === 'stories' ? 'title' : 'name'}]`,
          fill(item)
        ),
      () => save(id.v2, item)
    );
  const remove = (kind: Kind, id: Ids, row: string) =>
    act(
      'delete ' + row,
      { effect: 'removed', rows: [row] },
      undefined,
      () => v1Delete(editor.v1, kind, id.v1),
      () => v2Json(editor.v2, 'DELETE', `/${kind}/${id.v2}`)
    );
  const existing = (
    kind: Kind,
    id: number,
    name: string,
    field: string,
    v2Field: string,
    value: string
  ) =>
    act(
      name,
      { effect: 'changed', rows: [`${kind} ${id}`] },
      () => ({ [v2Field]: value }),
      () =>
        v1Submit(editor.v1, `/${kind}/${id}/edit`, field, (form) =>
          form.fill(field, value)
        ),
      () => v2Json(editor.v2, 'PATCH', `/${kind}/${id}`, { [v2Field]: value })
    );

  // Speakers. 50 and 52 are places of the fixtures.
  const speaker: Speaker = {
    alias: 'speaker-a',
    community: 'Vila Nova',
    born: '1951-02-03',
    birthplace: 52,
    photo: png('photo-of-speaker-a', 10),
  };
  const saveSpeaker = (id?: number) => (s: Speaker) =>
    v2Save(
      editor.v2,
      'speakers',
      id,
      v2Speaker(s),
      s.photo ? [['speaker_photo', s.photo]] : []
    );
  const speakerA = await create(
    'speakers',
    speaker,
    fillSpeaker,
    sentSpeaker,
    saveSpeaker(),
    [
      'attachments (speakers new:speaker-a, speaker_photo, files new:photo-of-speaker-a)',
    ]
  );
  const draftSpeaker: Speaker = {
    alias: 'speaker-b',
    community: 'Vila',
    born: '1960-01-01',
    birthplace: 52,
  };
  // The row must hold the edited name at the end, or it counts as another row.
  const speakerB = await create(
    'speakers',
    { ...draftSpeaker, alias: 'speaker-draft' },
    fillSpeaker,
    sentSpeaker,
    saveSpeaker(),
    [],
    true
  );
  await change(
    'speakers',
    speakerB,
    {
      ...draftSpeaker,
      community: 'Vila Velha',
      born: '1961-12-31',
      photo: png('photo-of-speaker-b', 20),
    },
    fillSpeaker,
    sentSpeaker,
    (id, s) => saveSpeaker(id)(s),
    [
      'attachments (speakers new:speaker-b, speaker_photo, files new:photo-of-speaker-b)',
    ]
  );

  // Places.
  const place: Place = {
    alias: 'place-a',
    type: 'river',
    region: REGION_OF_PLACE_A,
    lat: '-1.25',
    long: '-48.5',
    photo: photoOfPlaceA(),
    audio: sound('audio-of-place-a'),
  };
  const savePlace = (id?: number) => (p: Place) =>
    v2Save(editor.v2, 'places', id, v2Place(p), [
      ...(p.photo ? [['place_photo', p.photo] as [string, FormFile]] : []),
      ...(p.audio ? [['place_name_audio', p.audio] as [string, FormFile]] : []),
    ]);
  const placeA = await create(
    'places',
    place,
    fillPlace,
    sentPlace,
    savePlace(),
    [
      'attachments (places new:place-a, place_photo, files new:photo-of-place-a)',
      'attachments (places new:place-a, place_name_audio, files new:audio-of-place-a)',
    ]
  );
  const draftPlace: Place = {
    alias: 'place-b',
    type: 'lake',
    region: 'Sul',
    lat: '10.5',
    long: '20.25',
  };
  const placeB = await create(
    'places',
    { ...draftPlace, alias: 'place-draft' },
    fillPlace,
    sentPlace,
    savePlace(),
    [],
    true
  );
  await change(
    'places',
    placeB,
    {
      ...draftPlace,
      type: 'hill',
      region: 'Leste',
      lat: '11.125',
      photo: png('photo-of-place-b', 40),
    },
    fillPlace,
    sentPlace,
    (id, p) => savePlace(id)(p),
    [
      'attachments (places new:place-b, place_photo, files new:photo-of-place-b)',
    ]
  );

  // Stories.
  const story: Story = {
    alias: 'story-a',
    topic: 'rio',
    language: 'Portuguese',
    date: '2019-03-04',
    audience: ['user_only', 'community'],
    places: [both(52), placeA],
    speakers: [both(40), speakerA],
    location: placeA,
    interviewer: speakerA,
    media: png('media-of-story-a', 50),
  };
  const saveStory = (s: Story) => v2SaveStory(editor.v2, undefined, s);
  const linked = (alias: string) => [
    `story_places (stories new:${alias}, places 52)`,
    `story_places (stories new:${alias}, places new:place-a)`,
    `story_speakers (stories new:${alias}, speakers 40)`,
    `story_speakers (stories new:${alias}, speakers new:speaker-a)`,
  ];
  const storyA = await create(
    'stories',
    story,
    fillStory,
    sentStory,
    saveStory,
    [
      ...linked('story-a'),
      'attachments (stories new:story-a, story_media, files new:media-of-story-a)',
    ]
  );
  const draftStory: Story = {
    ...story,
    alias: 'story-b',
    media: undefined,
    audience: ['editor_only', 'editors'],
  };
  const storyB = await create(
    'stories',
    { ...draftStory, alias: 'story-draft' },
    fillStory,
    sentStory,
    saveStory,
    linked('story-draft'),
    true
  );
  await change(
    'stories',
    storyB,
    {
      ...draftStory,
      topic: 'mata',
      language: 'Spanish',
      date: '2020-05-06',
      audience: ['anonymous', 'public'],
      places: [placeB],
      speakers: [both(40), speakerB],
      location: both(52),
      interviewer: both(40),
      media: png('media-of-story-b', 60),
    },
    fillStory,
    sentStory,
    (id, s) => v2SaveStory(editor.v2, id, s),
    [
      'story_places (stories new:story-b, places new:place-b)',
      'story_speakers (stories new:story-b, speakers new:speaker-b)',
      'attachments (stories new:story-b, story_media, files new:media-of-story-b)',
    ],
    'story-draft'
  );
  await act(
    'create story story-without-links',
    { effect: 'added', rows: ['stories new:story-without-links'] },
    () => ({ privacy_level: privacyOf('public') }),
    () =>
      v1Submit(editor.v1, '/stories/new', 'story[title]', (form) =>
        form.fill('story[title]', nameOf('story-without-links'))
      ),
    // What the V1 form sends when only the title is typed: for everybody.
    () =>
      v2Json(editor.v2, 'POST', '/stories', {
        title: nameOf('story-without-links'),
        visibility: 'public',
      })
  );

  // One field of a row that was there before. Story 31 has only place 51,
  // which has no coordinates.
  await existing(
    'stories',
    1206,
    'edit story 1206',
    'story[topic]',
    'topic',
    'chuva'
  );
  await existing(
    'stories',
    31,
    'edit story 31',
    'story[topic]',
    'topic',
    'chuva'
  );
  await existing(
    'places',
    52,
    'edit place 52',
    'place[region]',
    'region',
    'Extremo'
  );
  await existing(
    'speakers',
    40,
    'edit speaker 40',
    'speaker[speaker_community]',
    'affiliation',
    'Vila Rica'
  );

  // Deletes: new rows without links, then old rows with links and files.
  const gone = {
    speakers: await create(
      'speakers',
      { ...draftSpeaker, alias: 'speaker-gone' },
      fillSpeaker,
      sentSpeaker,
      saveSpeaker(),
      [],
      true
    ),
    places: await create(
      'places',
      { ...draftPlace, alias: 'place-gone' },
      fillPlace,
      sentPlace,
      savePlace(),
      [],
      true
    ),
    stories: await create(
      'stories',
      { ...draftStory, alias: 'story-gone' },
      fillStory,
      sentStory,
      saveStory,
      linked('story-gone'),
      true
    ),
  };
  await remove('stories', gone.stories, 'stories new:story-gone');
  await remove('places', gone.places, 'places new:place-gone');
  await remove('speakers', gone.speakers, 'speakers new:speaker-gone');
  // Story 30 is part of a curriculum and place 50 and speaker 41 have stories.
  await remove('stories', both(32), 'stories 32');
  await remove('stories', both(30), 'stories 30');
  await remove('places', both(50), 'places 50');
  await remove('speakers', both(41), 'speakers 41');

  // Imports. The second row of places is there already, the last is a copy.
  const importRows = (
    actor: { v1: Actor; v2: Actor },
    name: string,
    kind: Kind,
    aliases: string[],
    rows: string[][],
    sent: Sent | undefined,
    mustRefuse?: true
  ) =>
    act(
      name,
      {
        effect: 'added',
        rows: aliases,
        // V2 keeps the CSV; V1 does not.
        also: ['files new:csv-of-' + aliases[0]!.split(':')[1]],
        ...(mustRefuse ? { mustRefuse } : {}),
      },
      sent,
      () => v1Import(actor.v1, kind, rows),
      () => v2Import(actor.v2, kind, rows)
    );
  const placeHead = [
    'name',
    'type_of_place',
    'description',
    'region',
    'lat',
    'long',
  ];
  const imported = [
    nameOf('import-place'),
    'village',
    'Uma linha',
    'Oeste',
    '1.5',
    '2.5',
  ];
  await importRows(
    admin,
    'import places',
    'places',
    ['places new:import-place'],
    [
      placeHead,
      imported,
      ['Marco Norte', 'other', 'Outra', 'Oeste', '3.5', '4.5'],
      imported,
    ],
    () => ({
      type_of_place: 'village',
      description: 'Uma linha',
      region: 'Oeste',
      latitude: 1.5,
      longitude: 2.5,
    })
  );
  await importRows(
    admin,
    'import speakers',
    'speakers',
    ['speakers new:import-speaker', 'places new:import-birthplace'],
    [
      ['name', 'speaker_community', 'birthdate', 'birthplace_id'],
      [
        nameOf('import-speaker'),
        'Vila Sol',
        '1940-07-08',
        nameOf('import-birthplace'),
      ],
    ],
    (_side, idOf) => ({
      affiliation: 'Vila Sol',
      birth_date: '1940-07-08',
      birthplace_id: idOf('places new:import-birthplace'),
    })
  );
  const importedStory = (alias: string) => [
    `stories new:${alias}`,
    `speakers new:${alias}-speaker`,
    `story_places (stories new:${alias}, places new:import-place)`,
    `story_speakers (stories new:${alias}, speakers new:import-speaker)`,
    `story_speakers (stories new:${alias}, speakers new:${alias}-speaker)`,
  ];
  const storyHead = [
    'title',
    'desc',
    'language',
    'topic',
    'date_interviewed',
    'permission_level',
    'speakers',
    'places',
  ];
  const storyRow = (alias: string, audience: string) => [
    nameOf(alias),
    'Uma linha',
    'Portuguese',
    'vento',
    '2018-09-10',
    audience,
    [nameOf('import-speaker'), nameOf(alias + '-speaker')].join(','),
    nameOf('import-place'),
  ];
  const sentStoryRow =
    (alias: string): Sent =>
    (_side, idOf) => ({
      description: 'Uma linha',
      language: 'Portuguese',
      topic: 'vento',
      date_interviewed: Date.parse('2018-09-10'),
      place_ids: String(idOf('places new:import-place')),
      speaker_ids: idList([
        idOf('speakers new:import-speaker'),
        idOf(`speakers new:${alias}-speaker`),
      ]),
    });
  await importRows(
    admin,
    'import stories',
    'stories',
    importedStory('import-story'),
    [storyHead, storyRow('import-story', 'members')],
    (side, idOf) => ({
      ...sentStoryRow('import-story')(side, idOf),
      privacy_level: privacyOf('community'),
    })
  );
  await importRows(
    admin,
    'import a story with a blank audience',
    'stories',
    importedStory('import-blank'),
    [storyHead, storyRow('import-blank', '')],
    // Without the audience: a blank one asks for nothing.
    sentStoryRow('import-blank')
  );

  // Roles. User 27 is a viewer without an email address.
  const setRole = (actor: { v1: Actor; v2: Actor }, name: string) =>
    act(
      name,
      { effect: 'changed', rows: ['users 27'] },
      () => ({ role: 'editor' }),
      () =>
        v1Submit(actor.v1, '/users/27/edit', 'user[role]', (form) =>
          form.fill('user[role]', 'editor')
        ),
      () => v2Json(actor.v2, 'PATCH', '/users/27', { role: 'editor' })
    );
  await setRole(admin, 'change the role of user 27');

  // The same attempts by a member; both sides must refuse them.
  const denied = (
    name: string,
    row: string,
    path: string,
    fields: Record<string, string>,
    v2: () => Promise<Result>
  ) =>
    act(
      'member: ' + name,
      attemptOn(row),
      undefined,
      async () => {
        const reply = await v1Send(member.v1, path, fields);
        return v1Refusal(reply) ?? done();
      },
      v2
    );
  for (const kind of ['stories', 'places', 'speakers'] as const) {
    const id = { stories: 1206, places: 52, speakers: 40 }[kind];
    const [one, field] = [ONE[kind], kind === 'stories' ? 'title' : 'name'];
    const alias = 'denied-' + one;
    const row = `${kind} ${id}`;
    await denied(
      'create ' + one,
      `${kind} new:${alias}`,
      '/' + kind,
      { [`${one}[${field}]`]: nameOf(alias) },
      () => v2Json(member.v2, 'POST', '/' + kind, { [field]: nameOf(alias) })
    );
    await denied(
      'edit ' + row,
      row,
      `/${row.replace(' ', '/')}`,
      { _method: 'patch', [`${one}[${field}]`]: nameOf(alias) },
      () =>
        v2Json(member.v2, 'PATCH', `/${kind}/${id}`, { [field]: nameOf(alias) })
    );
    await denied(
      'delete ' + row,
      row,
      `/${row.replace(' ', '/')}`,
      { _method: 'delete' },
      () => v2Json(member.v2, 'DELETE', `/${kind}/${id}`)
    );
  }
  await denied(
    'change the role of user 27',
    'users 27',
    '/users/27',
    { _method: 'patch', 'user[role]': 'admin' },
    () => v2Json(member.v2, 'PATCH', '/users/27', { role: 'admin' })
  );
  await importRows(
    member,
    'member: import places',
    'places',
    ['places new:import-by-member'],
    [
      placeHead,
      [
        nameOf('import-by-member'),
        'village',
        'Uma linha',
        'Oeste',
        '5.5',
        '6.5',
      ],
    ],
    undefined,
    true
  );
  plan.ids['place-a'] = placeA;
  plan.ids['story-a'] = storyA;
}

// ---- planted faults -------------------------------------------------------

const FAULTS = ['none', 'field', 'link', 'file'];

/**
 * Puts V2 back as the writes left it, and then plants one fault. So the state
 * is known, whatever an earlier or interrupted run did.
 */
async function plant(fault: string, planFile: string): Promise<void> {
  const { ids } = JSON.parse(readFileSync(planFile, 'utf8')) as typeof plan;
  const [place, story] = [ids['place-a']!.v2, ids['story-a']!.v2];
  const { v2 } = await sessions('editor_rio');
  const send = async (method: string, path: string, json: unknown) => {
    const { outcome, note } = await v2Json(v2, method, path, json);
    if (outcome !== 'done') throw new Failure(note);
  };
  for (const region of [
    REGION_OF_PLACE_A,
    ...(fault === 'field' ? ['Planted fault'] : []),
  ])
    await send('PATCH', `/places/${place}`, { region });
  for (const placeIds of [[52, place], ...(fault === 'link' ? [[52]] : [])])
    await send('PUT', `/stories/${story}/places`, { placeIds });

  const bytes = photoOfPlaceA().bytes;
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const db = v2Database();
  const key = db
    .prepare('SELECT storage_key FROM files WHERE checksum = ?')
    .pluck()
    .get(checksum) as string | undefined;
  db.close();
  if (!key) throw new Failure('V2 has no such file');
  if (fault === 'file') bytes[bytes.length - 1]! ^= 1;
  writeFileSync('/tmp/data/uploads/' + key, bytes);
}

const [command, file, fault = ''] = process.argv.slice(2);
if (
  !file ||
  !(command === 'run' || (command === 'fault' && FAULTS.includes(fault)))
) {
  console.error(
    'usage: writes.ts run PLAN_FILE | fault PLAN_FILE ' + FAULTS.join('|')
  );
  process.exit(2);
}
if (command === 'run') {
  await writes();
  writeFileSync(file, JSON.stringify(plan, null, 1));
  console.log(`actions: ${plan.actions.length}`);
} else await plant(fault, file);
await v1Database.end();
