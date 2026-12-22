/**
 * #282: `POST /v2/imports/preview` with media staged ahead of the request
 * through raw-body `POST /v2/media` and referenced by file id
 * (`mediaFileIds`). The preview never parses multipart media or hashes media
 * bytes on Workers; it only holds rows that already exist.
 *
 * Covered on Node SQLite, on the D1 batch path, and on the workerd runtime.
 */
import { assertPutSha256, rawUploadRequest } from '../helpers/raw-upload.js';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  vi,
} from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { and, eq, inArray, like } from 'drizzle-orm';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from './auth-test-utils.js';
import { deriveUserIdentityColumns } from '../../src/shared/utils/derived-columns.js';
import { tablesFor } from '../../src/db/dialect.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import {
  CommunityWritesRepository,
  type MapConfigUpsertInput,
} from '../../src/repositories/community-writes.repository.js';
import { MediaWritesRepository } from '../../src/repositories/media-writes.repository.js';
import { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';
import { ImportsService } from '../../src/services/imports.service.js';
import { createR2Storage } from '../../src/worker.js';
import type { FoundationStorage } from '../../src/services/hono-foundation.service.js';
import {
  ImportManifestDetailResponseSchema,
  MAX_IMPORT_MEDIA_FILES,
  MAX_IMPORT_MEDIA_REFS_PER_ROW,
  MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY,
} from '../../src/shared/schemas/imports.js';
import { MediaUploadResponseSchema } from '../../src/shared/schemas/media-v2.js';
import { DirectUploadSessionResponseSchema } from '../../src/shared/schemas/media-uploads-v2.js';

const sqlite = new Sqlite(':memory:');
sqlite.pragma('foreign_keys = ON');
const db = drizzle(sqlite);
const tables = tablesFor(db);

const TEST_DERIVED_KEY = makeDerivedKey();
const API_ORIGIN = 'https://api.example.test';
const CLIENT_ORIGIN = 'https://app.example.test';
const WORKER_ORIGIN = 'https://worker.test';
const APP_NOW = new Date('2026-06-15T12:00:00.000Z');

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const WAV_BYTES = (() => {
  const buf = new Uint8Array(44);
  buf.set(new TextEncoder().encode('RIFF'), 0);
  new DataView(buf.buffer).setUint32(4, 36, true);
  buf.set(new TextEncoder().encode('WAVEfmt '), 8);
  new DataView(buf.buffer).setUint32(16, 16, true);
  new DataView(buf.buffer).setUint16(20, 1, true);
  new DataView(buf.buffer).setUint16(22, 1, true);
  new DataView(buf.buffer).setUint32(24, 8000, true);
  new DataView(buf.buffer).setUint32(28, 8000, true);
  new DataView(buf.buffer).setUint16(32, 1, true);
  new DataView(buf.buffer).setUint16(34, 8, true);
  buf.set(new TextEncoder().encode('data'), 36);
  return buf;
})();

const sha256Hex = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

/** An id no upload can hold: UUID v4, fixed, never issued. */
const MISSING_ID = '4d1e0000-0000-4000-8000-00000000dead';
const NOT_FOUND = { error: 'Not found' };

/** #326: a media cell names an upload that was reclaimed before the preview kept it. */
const NAMED_FILE_UNAVAILABLE = {
  error:
    'A media file referenced in the CSV is no longer available. Upload it again and start a new preview.',
  code: 'import_referenced_media_unavailable',
};

/** Past every upload's age: a sweep under it considers retention only. */
const SWEEP_OLDER_THAN = new Date('2030-01-01T00:00:00.000Z');

/**
 * Two media filenames that differ as sent and once sanitized, but that the
 * staged-media resolver knows under one name (#282): the upload sanitizer
 * cuts a name at 180 characters, where it leaves a trailing space that only
 * a second pass removes.
 */
const WHOLE_AT_LIMIT = `${'a'.repeat(175)}.png`;
const CUT_AT_LIMIT = `${WHOLE_AT_LIMIT} extra.png`;

/** Two multipart media parts that a CSV media column cannot tell apart. */
const DUPLICATE_PART_MESSAGE =
  'Duplicate staged media filename: more than one multipart media part has this filename, so a CSV media column cannot tell them apart; stage each media file with POST /v2/media and reference these files by file id';

type MemEntry = { bytes: Uint8Array; contentType?: string; uploaded: Date };

/** Makes `objectVersion` throw, as a failed R2 `head` does. */
let storageDown = false;
/** Makes `read` fail, on the call itself or partway through the body. */
let readFault: 'call' | 'body' | null = null;

function createListableMemoryStorage(): {
  store: Map<string, MemEntry>;
  storage: FoundationStorage;
} {
  const store = new Map<string, MemEntry>();
  const storage: FoundationStorage = {
    async read(storageKey, range) {
      if (readFault === 'call') throw new Error('storage unavailable');
      const entry = store.get(storageKey);
      if (!entry) return null;
      if (readFault === 'body') {
        return {
          size: entry.bytes.byteLength,
          body: new ReadableStream<Uint8Array>({
            pull: (controller) =>
              controller.error(new Error('storage unavailable')),
          }),
        };
      }
      return {
        size: entry.bytes.byteLength,
        body: range
          ? entry.bytes.subarray(range.start, range.end + 1)
          : entry.bytes,
      };
    },
    async objectVersion(storageKey) {
      if (storageDown) throw new Error('storage unavailable');
      const entry = store.get(storageKey);
      return entry
        ? {
            size: entry.bytes.byteLength,
            etag: createHash('md5').update(entry.bytes).digest('hex'),
          }
        : null;
    },
    async put(storageKey, body, opts) {
      // The direct-upload journal is written as plain bytes (Node api mode).
      const merged =
        body instanceof Uint8Array
          ? body
          : await new Response(body)
              .arrayBuffer()
              .then((buffer) => new Uint8Array(buffer));
      assertPutSha256(merged, opts?.sha256);
      store.set(storageKey, {
        bytes: merged,
        contentType: opts?.contentType,
        uploaded: APP_NOW,
      });
      return { size: merged.byteLength };
    },
    async delete(storageKey) {
      store.delete(storageKey);
    },
    async list(options) {
      const prefix = options?.prefix ?? '';
      const entries = [...store.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => ({ key, uploaded: entry.uploaded }));
      return { entries, truncated: false };
    },
  };
  return { store, storage };
}

interface PreviewFormOptions {
  csvFilename?: string;
  csvText: string;
  fields?: Record<string, string>;
  /** Legacy multipart media parts (Node only; rejected on Workers). */
  mediaParts?: Array<{
    filename: string;
    contentType: string;
    bytes: Uint8Array;
  }>;
  /** Send the legacy media parts before the CSV part. */
  mediaFirst?: boolean;
}

/** `multipart/form-data` body for `POST /v2/imports/preview`. */
function buildPreviewForm(options: PreviewFormOptions): {
  bytes: Uint8Array;
  contentTypeHeader: string;
} {
  const boundary = `staged-bound-${Math.random().toString(16).slice(2)}`;
  const enc = new TextEncoder();
  const fieldChunks: Uint8Array[] = [];
  for (const [key, value] of Object.entries(options.fields ?? {})) {
    fieldChunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
      )
    );
  }
  const csvChunks = [
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${options.csvFilename ?? 'import.csv'}"\r\nContent-Type: text/csv\r\n\r\n`
    ),
    enc.encode(options.csvText),
    enc.encode('\r\n'),
  ];
  const mediaChunks = (options.mediaParts ?? []).flatMap((media) => [
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${media.filename}"\r\nContent-Type: ${media.contentType}\r\n\r\n`
    ),
    media.bytes,
    enc.encode('\r\n'),
  ]);
  const chunks = [
    ...fieldChunks,
    ...(options.mediaFirst ? mediaChunks : []),
    ...csvChunks,
    ...(options.mediaFirst ? [] : mediaChunks),
    enc.encode(`--${boundary}--\r\n`),
  ];
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const bytes = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    bytes.set(c, pos);
    pos += c.byteLength;
  }
  return {
    bytes,
    contentTypeHeader: `multipart/form-data; boundary=${boundary}`,
  };
}

type App = ReturnType<typeof createHonoApp>;

async function postPreview(
  target: App,
  options: PreviewFormOptions & { cookie?: string; origin?: string }
): Promise<Response> {
  const { cookie, origin, ...formOptions } = options;
  const form = buildPreviewForm(formOptions);
  const headers: Record<string, string> = {
    'content-type': form.contentTypeHeader,
    origin: origin ?? CLIENT_ORIGIN,
  };
  if (cookie) headers.cookie = cookie;
  return target.request(`${API_ORIGIN}/v2/imports/preview`, {
    method: 'POST',
    headers,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(form.bytes);
        controller.close();
      },
    }),
    duplex: 'half',
  } as RequestInit);
}

/** The `mediaFileIds` form field: ids returned by `POST /v2/media`. */
const declared = (fileIds: string[]) => ({
  mediaFileIds: JSON.stringify(fileIds),
});

/**
 * One D1-shaped client over an in-memory SQLite database. `onBeforeBatch`
 * receives the SQL of the statements a batch is about to run, after every
 * read the request made before it and before the batch's own writes.
 */
function createFakeD1(hooks?: {
  onBeforeBatch?: (queries: string[]) => Promise<void>;
}) {
  const d1Sqlite = new Sqlite(':memory:');
  d1Sqlite.pragma('foreign_keys = ON');
  migrate(drizzle(d1Sqlite), { migrationsFolder: './src/db/migrations' });
  const boundParams: number[] = [];
  const client = {
    prepare(query: string) {
      let params: unknown[] = [];
      const stmt = {
        query,
        bind(...vals: unknown[]) {
          params = vals;
          return stmt;
        },
        all: async () => ({
          results: d1Sqlite.prepare(query).all(...params),
          success: true,
          meta: {},
        }),
        raw: async () =>
          d1Sqlite
            .prepare(query)
            .raw(true)
            .all(...params) as unknown[],
        first: async () => d1Sqlite.prepare(query).get(...params) ?? null,
        run: async () => {
          const info = d1Sqlite.prepare(query).run(...params);
          return { success: true, meta: { changes: info.changes } };
        },
        _exec() {
          boundParams.push(params.length);
          const prepared = d1Sqlite.prepare(query);
          if (prepared.reader) {
            return { results: prepared.all(...params) };
          }
          const info = prepared.run(...params);
          return {
            results: [],
            success: true,
            meta: { changes: info.changes },
          };
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ _exec: () => unknown; query: string }>) {
      await hooks?.onBeforeBatch?.(stmts.map((statement) => statement.query));
      return d1Sqlite.transaction(() => stmts.map((s) => s._exec()))();
    },
  };
  return {
    db: drizzleD1(client as unknown as D1Database),
    sqlite: d1Sqlite,
    boundParams,
  };
}

let app: App;
let cleanup: MediaCleanupCoordinator;
let memStore: Map<string, MemEntry>;
const ids: Record<string, number> = {};
const cookies: Record<string, string> = {};
let ownPlaceId = 0;

async function insertRow(table: any, values: any): Promise<number> {
  const [inserted] = await db
    .insert(table)
    .values(values)
    .returning({ id: table.id });
  return inserted.id as number;
}

async function loginAs(email: string, communityId?: number): Promise<string> {
  const [row] = await db
    .select({ slug: tables.communities.slug })
    .from(tables.communities)
    .where(eq(tables.communities.id, communityId))
    .limit(1);
  const res = await app.request(`${API_ORIGIN}/v2/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identifier: email,
      derivedKey: TEST_DERIVED_KEY,
      communitySlug: row?.slug,
    }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function rawUpload(
  target: App,
  cookie: string,
  filename: string,
  bytes = PNG_BYTES
): Promise<Response> {
  const up = rawUploadRequest({
    filename,
    contentType: filename.endsWith('.wav') ? 'audio/wav' : 'image/png',
    bytes,
  });
  return target.request(`${API_ORIGIN}/v2/media${up.search}`, {
    method: 'POST',
    headers: { ...up.headers, cookie, origin: CLIENT_ORIGIN },
    body: up.body,
  });
}

/** Stage one media file the way a client does before an import preview. */
async function stageMedia(
  cookie: string,
  filename: string,
  bytes = PNG_BYTES
): Promise<string> {
  const res = await rawUpload(app, cookie, filename, bytes);
  expect(res.status).toBe(201);
  return MediaUploadResponseSchema.parse(await res.json()).data.id;
}

/**
 * An upload named before `POST /v2/media` sanitized stored names: its stored
 * `originalName` keeps the name as it was sent. No uploader is on record, so
 * only a same-community admin can hold it.
 */
async function stageUnsanitizedMedia(originalName: string): Promise<string> {
  const fileId = randomUUID();
  const storageKey = `communities/${ids.ownCommunity}/media/${fileId}`;
  const now = new Date('2026-06-15T12:00:00.000Z');
  await db.insert(tables.files).values({
    id: fileId,
    filename: fileId,
    originalName,
    path: storageKey,
    storageKey,
    url: `/v2/media/${fileId}`,
    mimeType: 'image/png',
    size: PNG_BYTES.byteLength,
    byteSize: PNG_BYTES.byteLength,
    checksum: sha256Hex(PNG_BYTES),
    communityId: ids.ownCommunity,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  // Commit re-verifies the held bytes against the stored checksum.
  memStore.set(storageKey, {
    bytes: PNG_BYTES,
    contentType: 'image/png',
    uploaded: APP_NOW,
  });
  return fileId;
}

function getMedia(cookie: string, fileId: string, suffix = '') {
  return app.request(`${API_ORIGIN}/v2/media/${fileId}${suffix}`, {
    headers: { cookie },
  });
}

async function fileRow(fileId: string) {
  const [row] = await db
    .select()
    .from(tables.files)
    .where(eq(tables.files.id, fileId));
  return row;
}

/** Everything a denied preview must leave untouched. */
async function snapshotState() {
  const files = await db
    .select({
      id: tables.files.id,
      isActive: tables.files.isActive,
      communityId: tables.files.communityId,
    })
    .from(tables.files)
    .orderBy(tables.files.id);
  const manifests = await db
    .select({
      id: tables.importManifests.id,
      status: tables.importManifests.status,
    })
    .from(tables.importManifests)
    .orderBy(tables.importManifests.id);
  const attachments = await db
    .select({ id: tables.attachments.id, fileId: tables.attachments.fileId })
    .from(tables.attachments)
    .orderBy(tables.attachments.id);
  const audits = await db
    .select({ id: tables.auditEntries.id, action: tables.auditEntries.action })
    .from(tables.auditEntries)
    .orderBy(tables.auditEntries.id);
  return {
    files,
    manifests,
    attachments,
    audits,
    keys: [...memStore.keys()].sort(),
  };
}

async function commitManifest(cookie: string, manifestId: number) {
  return app.request(`${API_ORIGIN}/v2/imports/${manifestId}/commit`, {
    method: 'POST',
    headers: { cookie, origin: CLIENT_ORIGIN },
  });
}

describe('POST /v2/imports/preview with media staged ahead of the request (#282)', () => {
  beforeAll(async () => {
    migrate(db, { migrationsFolder: './src/db/migrations' });
    const now = new Date('2026-06-01T12:00:00.000Z');
    const seed = await argon2Seed(TEST_DERIVED_KEY);

    ids.ownCommunity = await insertRow(tables.communities, {
      name: 'Staged Import Community',
      slug: 'staged-import-comm',
      publicStories: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    ids.foreignCommunity = await insertRow(tables.communities, {
      name: 'Staged Import Foreign Community',
      slug: 'staged-import-foreign-comm',
      publicStories: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });

    const addUser = async (email: string, role: string, communityId: number) =>
      insertRow(tables.users, {
        email,
        username: email.split('@')[0],
        ...deriveUserIdentityColumns({
          email,
          username: email.split('@')[0],
        }),
        firstName: role,
        lastName: 'Tester',
        ...seed,
        role,
        communityId,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      });
    await addUser('staged-editor@example.test', 'editor', ids.ownCommunity);
    await addUser('staged-editor2@example.test', 'editor', ids.ownCommunity);
    await addUser('staged-admin@example.test', 'admin', ids.ownCommunity);
    await addUser(
      'staged-foreign@example.test',
      'editor',
      ids.foreignCommunity
    );

    ownPlaceId = await insertRow(tables.places, {
      name: 'Staged Creek',
      communityId: ids.ownCommunity,
      latitude: 1.5,
      longitude: 2.5,
      isRestricted: false,
      createdAt: now,
      updatedAt: now,
    });

    const mem = createListableMemoryStorage();
    memStore = mem.store;
    cleanup = new MediaCleanupCoordinator(db, mem.storage, {
      now: () => APP_NOW,
    });
    app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      storage: mem.storage,
      mediaCleanup: cleanup,
      publicOrigin: API_ORIGIN,
      corsOrigins: [CLIENT_ORIGIN],
      secureCookies: false,
      serverSecret: makeServerSecret(),
      now: () => APP_NOW,
    });

    cookies.editor = await loginAs(
      'staged-editor@example.test',
      ids.ownCommunity
    );
    cookies.editor2 = await loginAs(
      'staged-editor2@example.test',
      ids.ownCommunity
    );
    cookies.admin = await loginAs(
      'staged-admin@example.test',
      ids.ownCommunity
    );
    cookies.foreign = await loginAs(
      'staged-foreign@example.test',
      ids.foreignCommunity
    );
  });

  beforeEach(async () => {
    // Keep the open-preview cap free; earlier previews keep their held rows.
    await db
      .update(tables.importManifests)
      .set({ status: 'discarded' })
      .where(eq(tables.importManifests.status, 'previewed'));
  });

  afterAll(() => {
    sqlite.close();
  });

  it('holds media matched by file id and by filename, keeps it unreachable, and activates it on commit', async () => {
    const picId = await stageMedia(cookies.editor, 'cedar.png');
    const wavId = await stageMedia(cookies.editor, 'cedar.wav', WAV_BYTES);
    const keysBefore = new Set(memStore.keys());
    // While they are plain staging uploads the uploader can still read them.
    expect((await getMedia(cookies.editor, picId)).status).toBe(200);

    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: 'places.csv',
      csvText: `name,photo,name_audio\nCedar Point,${picId},cedar.wav\n`,
      fields: { kind: 'places', ...declared([picId, wavId]) },
    });
    expect(res.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data;
    expect(data.status).toBe('previewed');
    expect(data.canCommit).toBe(true);
    expect(data.stagedMediaCount).toBe(2);
    expect(data.mediaSummary).toEqual({
      stagedCount: 2,
      existingReferencedCount: 0,
      totalAttachmentRefs: 2,
    });
    expect(data.previewRows).toEqual([
      {
        kind: 'places',
        rowNumber: 1,
        name: 'Cedar Point',
        descriptionExcerpt: null,
        typeOfPlace: null,
        region: null,
        latitude: null,
        longitude: null,
        attachments: [
          { role: 'place_photo', ordinal: 0, source: 'staged' },
          { role: 'place_name_audio', ordinal: 0, source: 'staged' },
        ],
      },
    ]);
    const wire = JSON.stringify(data);
    for (const secret of [picId, wavId, 'storageKey', 'checksum']) {
      expect(wire).not.toContain(secret);
    }

    // The preview stored only its source CSV; media bytes were never moved.
    const newKeys = [...memStore.keys()].filter((key) => !keysBefore.has(key));
    expect(newKeys).toHaveLength(1);
    expect(newKeys[0]).toContain('/imports/');
    expect(memStore.has(`communities/${ids.ownCommunity}/media/${picId}`)).toBe(
      true
    );

    // The existing rows are held: inactive, and unreachable on every surface.
    for (const [id, bytes] of [
      [picId, PNG_BYTES],
      [wavId, WAV_BYTES],
    ] as const) {
      const row = await fileRow(id);
      expect(row?.isActive).toBe(false);
      expect(row?.checksum).toBe(sha256Hex(bytes));
      expect((await getMedia(cookies.admin, id)).status).toBe(404);
      expect((await getMedia(cookies.admin, id, '/metadata')).status).toBe(404);
      const deleted = await app.request(`${API_ORIGIN}/v2/media/${id}`, {
        method: 'DELETE',
        headers: { cookie: cookies.admin, origin: CLIENT_ORIGIN },
      });
      expect(deleted.status).toBe(404);
    }

    // Held rows are protected from the unreferenced-file sweep.
    const swept = await cleanup.sweepUnreferencedFiles({
      fileIds: [picId, wavId],
      olderThan: new Date('2000-01-01T00:00:00.000Z'),
    });
    expect(swept.deletedCount).toBe(0);
    expect(await fileRow(picId)).toBeDefined();

    const commit = await commitManifest(cookies.editor, data.id);
    expect(commit.status).toBe(200);
    expect(
      ImportManifestDetailResponseSchema.parse(await commit.json()).data
        .resultSummary
    ).toMatchObject({ createdPlaces: 1, createdAttachments: 2 });
    expect((await fileRow(picId))?.isActive).toBe(true);
    expect((await fileRow(wavId))?.isActive).toBe(true);
    const served = await getMedia(cookies.editor, picId);
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it('holds a file staged through the direct-upload flow with a verified checksum, and one without a checksum only with a matching object', async () => {
    // Node api mode: the assembled digest is verified natively and stored.
    const create = await app.request(`${API_ORIGIN}/v2/media/uploads`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookies.editor,
        origin: CLIENT_ORIGIN,
      },
      body: JSON.stringify({
        filename: 'direct-pic.png',
        contentType: 'image/png',
        size: PNG_BYTES.byteLength,
        sha256: sha256Hex(PNG_BYTES),
        partSha256: [sha256Hex(PNG_BYTES)],
      }),
    });
    expect(create.status).toBe(201);
    const session = DirectUploadSessionResponseSchema.parse(
      await create.json()
    ).data;
    expect(session.mode).toBe('api');
    const etags: Array<{ partNumber: number; etag: string }> = [];
    for (const target of session.parts) {
      const part = PNG_BYTES.subarray(
        (target.partNumber - 1) * session.partSize,
        target.partNumber * session.partSize
      );
      const put = await app.request(target.url, {
        method: 'PUT',
        headers: {
          ...target.headers,
          cookie: cookies.editor,
          origin: CLIENT_ORIGIN,
          'content-length': String(part.byteLength),
        },
        body: part,
      });
      expect(put.status).toBe(200);
      etags.push({
        partNumber: target.partNumber,
        etag: put.headers.get('etag')!.replace(/"/g, ''),
      });
    }
    const done = await app.request(
      `${API_ORIGIN}/v2/media/uploads/${session.id}/complete`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: cookies.editor,
          origin: CLIENT_ORIGIN,
        },
        body: JSON.stringify({ parts: etags }),
      }
    );
    expect(done.status).toBe(201);
    const directFile = MediaUploadResponseSchema.parse(await done.json()).data;
    expect(directFile.checksum).toBe(sha256Hex(PNG_BYTES));

    const preview = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nDirect Upload Place,${directFile.id}\n`,
      fields: { kind: 'places', ...declared([directFile.id]) },
    });
    expect(preview.status).toBe(201);
    expect(
      ImportManifestDetailResponseSchema.parse(await preview.json()).data
        .stagedMediaCount
    ).toBe(1);
    expect((await fileRow(directFile.id))?.isActive).toBe(false);

    // A file with no stored checksum is usable only when its stored object is
    // there to bind (see the workerd test); this row has no object.
    const uncheckedId = randomUUID();
    const uncheckedKey = `communities/${ids.ownCommunity}/media/${uncheckedId}`;
    const now = new Date('2026-06-15T12:00:00.000Z');
    await db.insert(tables.files).values({
      id: uncheckedId,
      filename: uncheckedId,
      originalName: 'unchecked.png',
      path: uncheckedKey,
      storageKey: uncheckedKey,
      url: `/v2/media/${uncheckedId}`,
      mimeType: 'image/png',
      size: PNG_BYTES.byteLength,
      byteSize: PNG_BYTES.byteLength,
      checksum: null,
      communityId: ids.ownCommunity,
      // The caller's own upload, so only the object check can refuse it.
      uploadedBy: (
        await db
          .select({ id: tables.users.id })
          .from(tables.users)
          .where(eq(tables.users.email, 'staged-editor@example.test'))
      )[0]!.id,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    const previewUnchecked = () =>
      postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nUnchecked Place,${uncheckedId}\n`,
        fields: { kind: 'places', ...declared([uncheckedId]) },
      });
    const expectRefused = async () => {
      const before = await snapshotState();
      const refused = await previewUnchecked();
      expect(refused.status).toBe(404);
      expect(await refused.json()).toEqual(NOT_FOUND);
      expect(await snapshotState()).toEqual(before);
    };
    // No stored object, then one of the wrong size.
    await expectRefused();
    memStore.set(uncheckedKey, {
      bytes: PNG_BYTES.subarray(1),
      uploaded: APP_NOW,
    });
    await expectRefused();
    memStore.set(uncheckedKey, { bytes: PNG_BYTES, uploaded: APP_NOW });
    expect((await previewUnchecked()).status).toBe(201);
  });

  it('binds an upload without a checksum to its object and checks it again at commit', async () => {
    const previewUnchecksummed = async (name: string) => {
      const id = await stageMedia(cookies.editor, `${name}.png`);
      await db
        .update(tables.files)
        .set({ checksum: null })
        .where(eq(tables.files.id, id));
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\n${name},${id}\n`,
        fields: { kind: 'places', ...declared([id]) },
      });
      expect(res.status).toBe(201);
      const manifest = ImportManifestDetailResponseSchema.parse(
        await res.json()
      ).data;
      const key = (await fileRow(id))!.storageKey!;
      return { id, key, manifestId: manifest.id };
    };

    const replaced = await previewUnchecksummed('node-replaced');
    const changed = Uint8Array.from(PNG_BYTES);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
    memStore.set(replaced.key, { bytes: changed, uploaded: APP_NOW });
    expect(
      (await commitManifest(cookies.editor, replaced.manifestId)).status
    ).toBe(409);

    const removed = await previewUnchecksummed('node-removed');
    memStore.delete(removed.key);
    expect(
      (await commitManifest(cookies.editor, removed.manifestId)).status
    ).toBe(409);

    const kept = await previewUnchecksummed('node-kept');
    // The bindings carry storage keys and ETags: no response shows them.
    for (const path of ['', `/${kept.manifestId}`]) {
      const read = await app.request(`${API_ORIGIN}/v2/imports${path}`, {
        headers: { cookie: cookies.editor },
      });
      expect(read.status).toBe(200);
      const text = await read.text();
      expect(text).not.toContain('mediaObjectBindings');
      expect(text).not.toContain(kept.key);
    }
    expect((await commitManifest(cookies.editor, kept.manifestId)).status).toBe(
      200
    );
    expect((await fileRow(kept.id))?.isActive).toBe(true);
  });

  it('answers a retryable 503 and keeps everything when storage fails', async () => {
    const id = await stageMedia(cookies.editor, 'storage-down.png');
    await db
      .update(tables.files)
      .set({ checksum: null })
      .where(eq(tables.files.id, id));
    const preview = () =>
      postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nStorage Down,${id}\n`,
        fields: { kind: 'places', ...declared([id]) },
      });
    const expectUnavailable = async (res: Response) => {
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({
        code: 'import_storage_unavailable',
      });
    };
    try {
      const before = await snapshotState();
      storageDown = true;
      await expectUnavailable(await preview());
      expect(await snapshotState()).toEqual(before);

      storageDown = false;
      const res = await preview();
      expect(res.status).toBe(201);
      const manifestId = ImportManifestDetailResponseSchema.parse(
        await res.json()
      ).data.id;
      const held = await snapshotState();
      storageDown = true;
      await expectUnavailable(await commitManifest(cookies.editor, manifestId));
      expect(await snapshotState()).toEqual(held);

      storageDown = false;
      expect((await commitManifest(cookies.editor, manifestId)).status).toBe(
        200
      );
    } finally {
      storageDown = false;
    }
  });

  it('keeps a checksummed file through a read error and drops it when the object is gone', async () => {
    const id = await stageMedia(cookies.editor, 'read-fault.png');
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nRead Fault,${id}\n`,
      fields: { kind: 'places', ...declared([id]) },
    });
    expect(res.status).toBe(201);
    const manifestId = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data.id;
    const held = await snapshotState();
    try {
      for (const fault of ['call', 'body'] as const) {
        readFault = fault;
        const failed = await commitManifest(cookies.editor, manifestId);
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({
          code: 'import_storage_unavailable',
        });
        expect(await snapshotState()).toEqual(held);
      }
    } finally {
      readFault = null;
    }

    memStore.delete((await fileRow(id))!.storageKey!);
    expect((await commitManifest(cookies.editor, manifestId)).status).toBe(409);
    expect(await fileRow(id)).toBeUndefined();
  });

  it('lets an admin hold another editor’s staging upload', async () => {
    const sharedId = await stageMedia(cookies.editor2, 'shared-pic.png');
    const res = await postPreview(app, {
      cookie: cookies.admin,
      csvText: `name,photo\nAdmin Held Place,${sharedId}\n`,
      fields: { kind: 'places', ...declared([sharedId]) },
    });
    expect(res.status).toBe(201);
    expect((await fileRow(sharedId))?.isActive).toBe(false);
  });

  it('discard removes the held staged media rows and bytes', async () => {
    const keysBefore = new Set(memStore.keys());
    const picId = await stageMedia(cookies.editor, 'discarded-pic.png');
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nDiscarded Place,${picId}\n`,
      fields: { kind: 'places', ...declared([picId]) },
    });
    expect(res.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data;
    const heldKey = (await fileRow(picId))?.storageKey;
    const [manifestRow] = await db
      .select({ sourceFileId: tables.importManifests.sourceFileId })
      .from(tables.importManifests)
      .where(eq(tables.importManifests.id, data.id));
    const sourceKey = (await fileRow(manifestRow!.sourceFileId))?.storageKey;
    expect(memStore.has(heldKey!)).toBe(true);

    const discarded = await app.request(`${API_ORIGIN}/v2/imports/${data.id}`, {
      method: 'DELETE',
      headers: { cookie: cookies.editor, origin: CLIENT_ORIGIN },
    });
    expect(discarded.status).toBe(200);
    expect(
      ImportManifestDetailResponseSchema.parse(await discarded.json()).data
        .status
    ).toBe('discarded');
    // The held media row is gone with its bytes ...
    expect(await fileRow(picId)).toBeUndefined();
    expect(memStore.has(heldKey!)).toBe(false);
    // ... and the source CSV keeps only its inactive tombstone row (#280).
    const [sourceAfter] = await db
      .select()
      .from(tables.files)
      .where(eq(tables.files.id, manifestRow!.sourceFileId));
    expect(sourceAfter?.isActive).toBe(false);
    expect(memStore.has(sourceKey!)).toBe(false);
    expect([...memStore.keys()]).toEqual([...keysBefore]);
  });

  it('the expired-preview sweep purges held staged media rows and bytes', async () => {
    const keysBefore = new Set(memStore.keys());
    const picId = await stageMedia(cookies.editor, 'expired-pic.png');
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nExpired Place,${picId}\n`,
      fields: { kind: 'places', ...declared([picId]) },
    });
    expect(res.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data;
    const heldKey = (await fileRow(picId))?.storageKey;

    const swept = await cleanup.sweepExpiredImportPreviews({
      olderThan: new Date('2026-06-22T12:00:00.000Z'),
    });
    expect(swept.expiredCount).toBe(1);
    expect(swept.deletedBytesCount).toBe(2);
    const [manifestAfter] = await db
      .select({ status: tables.importManifests.status })
      .from(tables.importManifests)
      .where(eq(tables.importManifests.id, data.id));
    expect(manifestAfter?.status).toBe('discarded');
    expect(await fileRow(picId)).toBeUndefined();
    expect(memStore.has(heldKey!)).toBe(false);
    expect([...memStore.keys()]).toEqual([...keysBefore]);
  });

  it('answers an exact 404 and changes nothing for a foreign-community file id', async () => {
    const foreignId = await stageMedia(cookies.foreign, 'foreign-pic.png');
    const before = await snapshotState();

    // Referenced by id ...
    const byId = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nCross Community Place,${foreignId}\n`,
      fields: { kind: 'places', ...declared([foreignId]) },
    });
    expect(byId.status).toBe(404);
    expect(await byId.json()).toEqual(NOT_FOUND);

    // ... and by filename: the answer does not reveal that the id exists.
    const byName = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,photo\nCross Community Place,foreign-pic.png\n',
      fields: { kind: 'places', ...declared([foreignId]) },
    });
    expect(byName.status).toBe(404);
    expect(await byName.json()).toEqual(NOT_FOUND);
    expect(await snapshotState()).toEqual(before);

    // One valid id never carries an invalid one through.
    const ownId = await stageMedia(cookies.editor, 'mixed-pic.png');
    const mixedBefore = await snapshotState();
    const mixed = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nMixed Place,${ownId}|${foreignId}\n`,
      fields: { kind: 'places', ...declared([ownId, foreignId]) },
    });
    expect(mixed.status).toBe(404);
    expect(await mixed.json()).toEqual(NOT_FOUND);
    expect(await snapshotState()).toEqual(mixedBefore);
    expect((await fileRow(ownId))?.isActive).toBe(true);
    // The foreign upload itself is untouched and still private to its uploader.
    expect((await fileRow(foreignId))?.isActive).toBe(true);
    expect((await getMedia(cookies.foreign, foreignId)).status).toBe(200);
  });

  it('rejects an already-attached id, which stays usable only as an undeclared existing file', async () => {
    const attachedId = await stageMedia(cookies.editor, 'attached-pic.png');
    const attach = await app.request(`${API_ORIGIN}/v2/attachments`, {
      method: 'POST',
      headers: {
        cookie: cookies.editor,
        origin: CLIENT_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        fileId: attachedId,
        ownerType: 'place',
        ownerId: ownPlaceId,
        role: 'place_photo',
      }),
    });
    expect(attach.status).toBe(201);
    const before = await snapshotState();

    const declaredRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nAttached Place,${attachedId}\n`,
      fields: { kind: 'places', ...declared([attachedId]) },
    });
    expect(declaredRes.status).toBe(404);
    expect(await declaredRes.json()).toEqual(NOT_FOUND);
    expect(await snapshotState()).toEqual(before);

    // Undeclared, the same attached file is still an ordinary existing
    // reference: the pre-#282 behaviour for file-id references is unchanged.
    const existing = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nExisting Ref Place,${attachedId}\n`,
      fields: { kind: 'places' },
    });
    expect(existing.status).toBe(201);
    expect(
      ImportManifestDetailResponseSchema.parse(await existing.json()).data
        .mediaSummary
    ).toEqual({
      stagedCount: 0,
      existingReferencedCount: 1,
      totalAttachmentRefs: 1,
    });
  });

  it('keeps an unattached upload that a preview names by UUID without listing it, and reclaims it once that preview is discarded (#326)', async () => {
    // The same existing-file reference for an upload nothing has attached:
    // the uploader's own staging upload.
    const namedId = await stageMedia(cookies.editor, 'named-pic.png');
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nNamed Place,${namedId}\n`,
      fields: { kind: 'places' },
    });
    expect(res.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data;
    const [manifestRow] = await db
      .select({
        stagedFileIds: tables.importManifests.stagedFileIds,
        normalizedRows: tables.importManifests.normalizedRows,
      })
      .from(tables.importManifests)
      .where(eq(tables.importManifests.id, data.id));
    // The preview keeps this upload through its normalized rows alone: it is
    // neither declared staged media nor attached, so no relation names it.
    expect(manifestRow!.stagedFileIds).toEqual([]);
    expect(JSON.stringify(manifestRow!.normalizedRows).includes(namedId)).toBe(
      true
    );
    const namedKey = (await fileRow(namedId))?.storageKey!;
    expect(memStore.has(namedKey)).toBe(true);

    // Positive control: an upload of the same age that no preview names.
    const unheldId = await stageMedia(cookies.editor, 'unheld-pic.png');
    const unheldKey = (await fileRow(unheldId))?.storageKey!;
    const olderThan = new Date('2030-01-01T00:00:00.000Z');

    // Past the retention window, the unreferenced-file sweep reclaims the
    // upload no preview holds and leaves the named one, row and bytes.
    expect(
      await cleanup.sweepUnreferencedFiles({
        fileIds: [namedId, unheldId],
        olderThan,
      })
    ).toEqual({ deletedCount: 1, failedCount: 0 });
    expect(await fileRow(unheldId)).toBeUndefined();
    expect(memStore.has(unheldKey)).toBe(false);
    expect((await fileRow(namedId))?.isActive).toBe(true);
    expect(memStore.has(namedKey)).toBe(true);

    // Discarding the preview ends its hold: the next sweep reclaims the
    // upload with its bytes.
    const discarded = await app.request(`${API_ORIGIN}/v2/imports/${data.id}`, {
      method: 'DELETE',
      headers: { cookie: cookies.editor, origin: CLIENT_ORIGIN },
    });
    expect(discarded.status).toBe(200);
    expect(await fileRow(namedId)).toBeDefined();
    expect(memStore.has(namedKey)).toBe(true);
    expect(
      await cleanup.sweepUnreferencedFiles({ fileIds: [namedId], olderThan })
    ).toEqual({ deletedCount: 1, failedCount: 0 });
    expect(await fileRow(namedId)).toBeUndefined();
    expect(memStore.has(namedKey)).toBe(false);
  });

  // The other side of that hold. A preview resolves and authorizes the upload
  // a media cell names by UUID before it uploads its source CSV, and persists
  // its rows later. Until the manifest exists nothing names the upload, so in
  // between the unreferenced-file sweep takes an unattached one, row and
  // bytes. The sweep is placed after the preview's last read of the upload:
  // only the write itself can notice, and it must refuse, or the preview
  // opens on a reference nothing can resolve.
  it('refuses a preview that names an upload the unreferenced-file sweep reclaimed before the preview was persisted (#326)', async () => {
    const namedId = await stageMedia(cookies.editor, 'swept-pic.png');
    const namedKey = (await fileRow(namedId))?.storageKey!;
    const authorizeReuse = MediaWritesRepository.prototype.authorizeAttachReuse;
    let swept: Promise<{ deletedCount: number; failedCount: number }>;
    let afterSweep: Awaited<ReturnType<typeof snapshotState>>;
    const reuse = vi
      .spyOn(MediaWritesRepository.prototype, 'authorizeAttachReuse')
      .mockImplementation(async function (this: MediaWritesRepository, input) {
        const verdict = await authorizeReuse.call(this, input);
        // Fires once, for the named upload.
        if (input.file.id === namedId && !swept) {
          swept = cleanup.sweepUnreferencedFiles({
            fileIds: [namedId],
            olderThan: SWEEP_OLDER_THAN,
          });
          await swept;
          afterSweep = await snapshotState();
        }
        return verdict;
      });
    let preview: Response;
    try {
      preview = await postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nSwept Place,${namedId}\n`,
        fields: { kind: 'places' },
      });
    } finally {
      reuse.mockRestore();
    }

    // The sweep did take the upload, row and bytes: nothing held it yet.
    expect(await swept!).toEqual({ deletedCount: 1, failedCount: 0 });
    expect(await fileRow(namedId)).toBeUndefined();
    expect(memStore.has(namedKey)).toBe(false);

    // The preview was refused and told to upload the file again ...
    expect(preview!.status).toBe(409);
    expect(await preview!.json()).toEqual(NAMED_FILE_UNAVAILABLE);

    // ... and nothing of it was persisted: no manifest, no source CSV row,
    // no audit entry, and no stored bytes beyond what the sweep left.
    expect(await snapshotState()).toEqual(afterSweep!);
  });

  // The same refusal for an upload that is still there but no longer an
  // existing file this preview may name: another preview claimed it, or it
  // was restricted, after this preview resolved it.
  it.each([
    ['held by another preview', false],
    ['restricted', true],
  ] as const)(
    'refuses a preview that names an upload that was %s before the preview was persisted (#326)',
    async (_changed, restrict) => {
      const namedId = await stageMedia(cookies.editor, 'changed-pic.png');
      const authorizeReuse =
        MediaWritesRepository.prototype.authorizeAttachReuse;
      let fired = false;
      let afterChange: Awaited<ReturnType<typeof snapshotState>>;
      const reuse = vi
        .spyOn(MediaWritesRepository.prototype, 'authorizeAttachReuse')
        .mockImplementation(async function (
          this: MediaWritesRepository,
          input
        ) {
          const verdict = await authorizeReuse.call(this, input);
          // Fires once, for the named upload.
          if (input.file.id === namedId && !fired) {
            fired = true;
            if (restrict) {
              await db
                .update(tables.files)
                .set({
                  culturalRestrictions: { accessLevel: 'family' },
                })
                .where(eq(tables.files.id, namedId));
            } else {
              // A second preview lists the upload, which it then holds.
              const holding = await postPreview(app, {
                cookie: cookies.editor,
                csvText: `name,photo\nHolding Place,${namedId}\n`,
                fields: { kind: 'places', ...declared([namedId]) },
              });
              expect(holding.status).toBe(201);
            }
            afterChange = await snapshotState();
          }
          return verdict;
        });
      let preview: Response;
      try {
        preview = await postPreview(app, {
          cookie: cookies.editor,
          csvText: `name,photo\nChanged Place,${namedId}\n`,
          fields: { kind: 'places' },
        });
      } finally {
        reuse.mockRestore();
      }

      expect(preview!.status).toBe(409);
      expect(await preview!.json()).toEqual(NAMED_FILE_UNAVAILABLE);
      // The other preview's hold, or the restriction, is exactly as it was.
      expect(await snapshotState()).toEqual(afterChange!);
    }
  );

  it('answers the same 404 for a missing id and for an upload deleted before the preview', async () => {
    const missing = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nMissing Place,${MISSING_ID}\n`,
      fields: { kind: 'places', ...declared([MISSING_ID]) },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual(NOT_FOUND);

    const removedId = await stageMedia(cookies.editor, 'removed-pic.png');
    const removed = await app.request(`${API_ORIGIN}/v2/media/${removedId}`, {
      method: 'DELETE',
      headers: { cookie: cookies.editor, origin: CLIENT_ORIGIN },
    });
    expect(removed.status).toBe(204);
    expect(await fileRow(removedId)).toBeUndefined();
    // The delete wrote its own audit entry; compare against the state after it.
    const afterDelete = await snapshotState();

    const gone = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nRemoved Place,${removedId}\n`,
      fields: { kind: 'places', ...declared([removedId]) },
    });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual(NOT_FOUND);
    expect(await snapshotState()).toEqual(afterDelete);
  });

  it('keeps another editor’s private staging upload private', async () => {
    const privateId = await stageMedia(cookies.editor2, 'private-pic.png');
    const before = await snapshotState();
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nTaken Place,${privateId}\n`,
      fields: { kind: 'places', ...declared([privateId]) },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(NOT_FOUND);
    expect(await snapshotState()).toEqual(before);
    expect((await fileRow(privateId))?.isActive).toBe(true);
  });

  it('holds a staged upload for exactly one preview', async () => {
    const picId = await stageMedia(cookies.editor, 'once-pic.png');
    const keysBefore = new Set(memStore.keys());
    const first = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nFirst Place,${picId}\n`,
      fields: { kind: 'places', ...declared([picId]) },
    });
    expect(first.status).toBe(201);
    const heldBefore = await snapshotState();

    // The same editor, another editor and an admin all get the same answer.
    for (const cookie of [cookies.editor, cookies.editor2, cookies.admin]) {
      const second = await postPreview(app, {
        cookie,
        csvText: `name,photo\nSecond Place,${picId}\n`,
        fields: { kind: 'places', ...declared([picId]) },
      });
      expect(second.status).toBe(404);
      expect(await second.json()).toEqual(NOT_FOUND);
    }
    // No manifest, no source CSV and no change to the held row.
    expect(await snapshotState()).toEqual(heldBefore);
    expect(
      [...memStore.keys()].filter((key) => !keysBefore.has(key))
    ).toHaveLength(1);
  });

  // The other side of that race: the attach resolved the upload while it was
  // still an active staging upload, and a preview held it before the attach's
  // own write. The hold is placed between the two, after the attach's last
  // read, so only a check made by the write itself can refuse it.
  it('refuses an attach that resolved a staging upload before a preview held it', async () => {
    const picId = await stageMedia(cookies.editor, 'held-before-attach.png');
    const resolveReuse = MediaWritesRepository.prototype.authorizeAttachReuse;
    let holding: Response | undefined;
    const reuse = vi
      .spyOn(MediaWritesRepository.prototype, 'authorizeAttachReuse')
      .mockImplementation(async function (this: MediaWritesRepository, input) {
        const verdict = await resolveReuse.call(this, input);
        if (input.file.id === picId && !holding) {
          holding = await postPreview(app, {
            cookie: cookies.editor,
            csvText: `name,photo\nHeld First Place,${picId}\n`,
            fields: { kind: 'places', ...declared([picId]) },
          });
        }
        return verdict;
      });
    let attach: Response;
    try {
      attach = await app.request(`${API_ORIGIN}/v2/attachments`, {
        method: 'POST',
        headers: {
          cookie: cookies.editor,
          origin: CLIENT_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          fileId: picId,
          ownerType: 'place',
          ownerId: ownPlaceId,
          role: 'place_photo',
        }),
      });
    } finally {
      reuse.mockRestore();
    }
    expect(holding?.status).toBe(201);
    expect(attach.status).toBe(404);
    expect(await attach.json()).toEqual(NOT_FOUND);

    // The upload belongs to the preview alone: nothing was attached to it ...
    const relations = await db
      .select({ id: tables.attachments.id })
      .from(tables.attachments)
      .where(eq(tables.attachments.fileId, picId));
    expect(relations).toEqual([]);
    // ... the preview still holds it, unreachable on every surface ...
    expect((await fileRow(picId))?.isActive).toBe(false);
    expect((await getMedia(cookies.editor, picId)).status).toBe(404);
    expect((await getMedia(cookies.admin, picId)).status).toBe(404);
    // ... and the refused attach left a denied audit entry, never a success.
    const attachAudits = await db
      .select({ outcome: tables.auditEntries.outcome })
      .from(tables.auditEntries)
      .where(
        and(
          eq(tables.auditEntries.action, 'attachment.create'),
          like(tables.auditEntries.resourceIds, `%${picId}%`)
        )
      );
    expect(attachAudits).toEqual([{ outcome: 'denied' }]);
  });

  // The same race for a map save. `PUT /v2/community/map-config` reads the
  // upload as an active file of the community, and a preview holds it before
  // the save writes. The write must refuse on its own: a map that points at
  // held media is a map with unreachable media, and its foreign key keeps the
  // held row from being deleted, so the preview could never be discarded.
  it('refuses a map save that resolved a staging upload before a preview held it, so the preview can still be discarded', async () => {
    const picId = await stageMedia(cookies.admin, 'held-before-map.png');
    const findFile = CommunityWritesRepository.prototype.findCommunityFile;
    let holding: Response | undefined;
    const lookup = vi
      .spyOn(CommunityWritesRepository.prototype, 'findCommunityFile')
      .mockImplementation(async function (
        this: CommunityWritesRepository,
        communityId: number,
        fileId: string
      ) {
        // The last read of the upload before the save's write.
        const file = await findFile.call(this, communityId, fileId);
        if (fileId === picId && !holding) {
          holding = await postPreview(app, {
            cookie: cookies.admin,
            csvText: `name,photo\nHeld Before Map Place,${picId}\n`,
            fields: { kind: 'places', ...declared([picId]) },
          });
        }
        return file;
      });
    let save: Response;
    try {
      save = await app.request(`${API_ORIGIN}/v2/community/map-config`, {
        method: 'PUT',
        headers: {
          cookie: cookies.admin,
          origin: CLIENT_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ zoom: 6, staticMapFileId: picId }),
      });
    } finally {
      lookup.mockRestore();
    }
    expect(holding?.status).toBe(201);
    expect(save.status).toBe(400);
    expect(await save.json()).toEqual({
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [
          {
            path: 'staticMapFileId',
            message:
              'Referenced static map file was not found in this community',
          },
        ],
      },
    });
    // Nothing of the save was kept: no map configuration ...
    const configs = await db
      .select()
      .from(tables.communityMapConfigs)
      .where(eq(tables.communityMapConfigs.communityId, ids.ownCommunity));
    expect(configs).toEqual([]);
    // ... and no success audit entry.
    const saveAudits = await db
      .select({ id: tables.auditEntries.id })
      .from(tables.auditEntries)
      .where(
        and(
          eq(tables.auditEntries.action, 'community.map_config.update'),
          eq(tables.auditEntries.communityId, ids.ownCommunity)
        )
      );
    expect(saveAudits).toEqual([]);

    // The preview alone holds the upload, and discarding it is not blocked by
    // a map reference: the held row and its bytes are removed.
    const data = ImportManifestDetailResponseSchema.parse(
      await holding!.json()
    ).data;
    const heldKey = (await fileRow(picId))?.storageKey;
    expect((await fileRow(picId))?.isActive).toBe(false);
    const discarded = await app.request(`${API_ORIGIN}/v2/imports/${data.id}`, {
      method: 'DELETE',
      headers: { cookie: cookies.admin, origin: CLIENT_ORIGIN },
    });
    expect(discarded.status).toBe(200);
    expect(await fileRow(picId)).toBeUndefined();
    expect(memStore.has(heldKey!)).toBe(false);
  });

  // The uniform 404 must not depend on where a dead id sits in `mediaFileIds`:
  // every listed id is judged available first, and only then is a file refused
  // for its filename or its references.
  it('answers the same 404 in either order when one listed id is not adoptable, whatever another listed file would be refused for', async () => {
    const idleId = await stageMedia(cookies.editor, 'order-idle.png');
    const twinA = await stageMedia(cookies.editor, 'order-twin.png');
    const twinB = await stageMedia(cookies.editor, 'order-twin.png');
    const attachedId = await stageMedia(cookies.editor, 'order-attached.png');
    const attached = await app.request(`${API_ORIGIN}/v2/attachments`, {
      method: 'POST',
      headers: {
        cookie: cookies.editor,
        origin: CLIENT_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        fileId: attachedId,
        ownerType: 'place',
        ownerId: ownPlaceId,
        role: 'place_photo',
      }),
    });
    expect(attached.status).toBe(201);
    const heldId = await stageMedia(cookies.editor, 'order-held.png');
    const holding = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nOrder Holder,${heldId}\n`,
      fields: { kind: 'places', ...declared([heldId]) },
    });
    expect(holding.status).toBe(201);
    const foreignId = await stageMedia(cookies.foreign, 'order-foreign.png');
    const before = await snapshotState();

    // The CSV leaves a file unreferenced, or names two files by one filename.
    const unreferenced = 'name,photo\nOrder Place,\n';
    const twins = 'name,photo\nTwin Place,order-twin.png\n';
    // Listed alone, the caller's own files are refused with 400 ...
    for (const [listed, csvText] of [
      [[idleId], unreferenced],
      [[twinA, twinB], twins],
    ] as const) {
      const ownFiles = await postPreview(app, {
        cookie: cookies.editor,
        csvText,
        fields: { kind: 'places', ...declared([...listed]) },
      });
      expect(ownFiles.status).toBe(400);
    }
    // ... but that refusal never outranks a missing, foreign, attached or
    // held id, wherever it sits in the list.
    for (const [reason, deadId] of Object.entries({
      missing: MISSING_ID,
      foreign: foreignId,
      attached: attachedId,
      held: heldId,
    })) {
      const orders: Array<[string, string[], string]> = [
        ['after an unreferenced file', [idleId, deadId], unreferenced],
        ['before an unreferenced file', [deadId, idleId], unreferenced],
        ['after an ambiguous filename', [twinA, twinB, deadId], twins],
        ['before an ambiguous filename', [deadId, twinA, twinB], twins],
      ];
      for (const [position, listed, csvText] of orders) {
        const res = await postPreview(app, {
          cookie: cookies.editor,
          csvText,
          fields: { kind: 'places', ...declared(listed) },
        });
        expect(res.status, `a ${reason} id ${position}`).toBe(404);
        expect(await res.json(), `a ${reason} id ${position}`).toEqual(
          NOT_FOUND
        );
      }
    }
    expect(await snapshotState()).toEqual(before);
    expect((await fileRow(idleId))?.isActive).toBe(true);
    expect((await fileRow(twinA))?.isActive).toBe(true);
    expect((await fileRow(twinB))?.isActive).toBe(true);
    expect((await getMedia(cookies.foreign, foreignId)).status).toBe(200);
  });

  it('rejects a declared file the CSV does not reference, naming its index, and holds nothing for invalid rows', async () => {
    const usedId = await stageMedia(cookies.editor, 'used-pic.png');
    const idleId = await stageMedia(cookies.editor, 'idle-pic.png');
    const before = await snapshotState();

    const unreferenced = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nGood Place,${usedId}\n`,
      fields: { kind: 'places', ...declared([usedId, idleId]) },
    });
    expect(unreferenced.status).toBe(400);
    expect(await unreferenced.json()).toEqual({
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [
          {
            path: 'mediaFileIds[1]',
            message:
              'Staged media file is not referenced by any CSV media column',
          },
        ],
      },
    });
    expect(await snapshotState()).toEqual(before);

    // A file referenced only by a row with errors is not held: it stays the
    // uploader's active staging upload, ready for a corrected preview.
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nGood Place Two,${usedId}\n,${idleId}\n`,
      fields: { kind: 'places', ...declared([usedId, idleId]) },
    });
    expect(res.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data;
    expect(data.canCommit).toBe(false);
    expect(data.validRowCount).toBe(1);
    expect(data.stagedMediaCount).toBe(1);
    expect((await fileRow(usedId))?.isActive).toBe(false);
    expect((await fileRow(idleId))?.isActive).toBe(true);
    expect((await getMedia(cookies.editor, idleId)).status).toBe(200);
  });

  it('still rejects an unreferenced declared file when another row has an over-limit media cell', async () => {
    const usedId = await stageMedia(cookies.editor, 'crowded-pic.png');
    const idleId = await stageMedia(cookies.editor, 'idle-crowded-pic.png');
    const before = await snapshotState();
    // One reference over the per-column cap makes the row a `too_many_refs`
    // error. The cell still references `usedId`, by id, and nothing else, so
    // the idle file is referenced by no CSV media column.
    const crowded = [
      usedId,
      ...Array.from({ length: MAX_IMPORT_MEDIA_REFS_PER_ROW }, () =>
        randomUUID()
      ),
    ].join('|');

    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nCrowded Place,${crowded}\n`,
      fields: { kind: 'places', ...declared([usedId, idleId]) },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [
          {
            path: 'mediaFileIds[1]',
            message:
              'Staged media file is not referenced by any CSV media column',
          },
        ],
      },
    });
    expect(await snapshotState()).toEqual(before);
  });

  it('counts a file referenced only inside an over-limit media cell as referenced, and holds nothing for that row', async () => {
    const crowdedId = await stageMedia(cookies.editor, 'crowded-name.png');
    // Referenced by filename, past the per-column cap: the row is still an
    // error, so the file is referenced yet never held.
    const crowded = Array.from(
      { length: MAX_IMPORT_MEDIA_REFS_PER_ROW + 1 },
      () => randomUUID()
    );
    crowded[MAX_IMPORT_MEDIA_REFS_PER_ROW] = 'crowded-name.png';

    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nCrowded Place,${crowded.join('|')}\n`,
      fields: { kind: 'places', ...declared([crowdedId]) },
    });
    expect(res.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data;
    expect(data.canCommit).toBe(false);
    expect(data.validRowCount).toBe(0);
    expect(data.stagedMediaCount).toBe(0);
    expect(
      data.rowErrors.map((rowError) => [rowError.field, rowError.code])
    ).toEqual([['photo', 'too_many_refs']]);
    expect((await fileRow(crowdedId))?.isActive).toBe(true);
    expect((await getMedia(cookies.editor, crowdedId)).status).toBe(200);
  });

  // `POST /v2/media` stores a sanitized display name, so `café.png` is stored
  // as `caf-.png`. A CSV is written against the filename the uploader sent, so
  // a media column must find the file under that name as well.
  it('finds a listed file by the filename the uploader sent, which is not its stored name', async () => {
    const picId = await stageMedia(cookies.editor, 'café.png');
    expect((await fileRow(picId))?.originalName).toBe('caf-.png');

    // Named as it was sent ...
    const asSent = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,photo\nCafé Place,café.png\n',
      fields: { kind: 'places', ...declared([picId]) },
    });
    expect(asSent.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await asSent.json()
    ).data;
    expect(data.canCommit).toBe(true);
    expect(data.stagedMediaCount).toBe(1);
    expect(data.previewRows).toEqual([
      {
        kind: 'places',
        rowNumber: 1,
        name: 'Café Place',
        descriptionExcerpt: null,
        typeOfPlace: null,
        region: null,
        latitude: null,
        longitude: null,
        attachments: [{ role: 'place_photo', ordinal: 0, source: 'staged' }],
      },
    ]);
    expect((await fileRow(picId))?.isActive).toBe(false);
    const committed = await commitManifest(cookies.editor, data.id);
    expect(committed.status).toBe(200);
    expect(
      ImportManifestDetailResponseSchema.parse(await committed.json()).data
        .resultSummary
    ).toMatchObject({ createdPlaces: 1, createdAttachments: 1 });

    // ... and as it is stored: both spellings name the upload.
    const storedId = await stageMedia(cookies.editor, 'café.png');
    const asStored = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,photo\nStored Name Place,caf-.png\n',
      fields: { kind: 'places', ...declared([storedId]) },
    });
    expect(asStored.status).toBe(201);
    expect(
      ImportManifestDetailResponseSchema.parse(await asStored.json()).data
        .stagedMediaCount
    ).toBe(1);
    expect((await fileRow(storedId))?.isActive).toBe(false);

    // A file id is still matched exactly as written: cleaning a token never
    // turns it into the id of a listed file.
    const exactId = await stageMedia(cookies.editor, 'exact-id.png');
    const decorated = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nDecorated Id Place,photos/${exactId}\n`,
      fields: { kind: 'places', ...declared([exactId]) },
    });
    expect(decorated.status).toBe(400);
    expect(await decorated.json()).toEqual({
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [
          {
            path: 'mediaFileIds[0]',
            message:
              'Staged media file is not referenced by any CSV media column',
          },
        ],
      },
    });
    expect((await fileRow(exactId))?.isActive).toBe(true);

    // A filename is matched the same way inside an over-limit media cell.
    const crowdedId = await stageMedia(cookies.editor, 'café.png');
    const crowded: string[] = Array.from(
      { length: MAX_IMPORT_MEDIA_REFS_PER_ROW + 1 },
      () => randomUUID()
    );
    crowded[MAX_IMPORT_MEDIA_REFS_PER_ROW] = 'café.png';
    const overLimit = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nCrowded Café,${crowded.join('|')}\n`,
      fields: { kind: 'places', ...declared([crowdedId]) },
    });
    expect(overLimit.status).toBe(201);
    const overLimitData = ImportManifestDetailResponseSchema.parse(
      await overLimit.json()
    ).data;
    expect(overLimitData.canCommit).toBe(false);
    expect(overLimitData.stagedMediaCount).toBe(0);
    expect((await fileRow(crowdedId))?.isActive).toBe(true);

    // An upload named before the sanitizer existed keeps its name as sent.
    // It is still found by that name, exactly as before.
    const legacyId = await stageUnsanitizedMedia('café.png');
    const legacy = await postPreview(app, {
      cookie: cookies.admin,
      csvText: 'name,photo\nLegacy Name Place,café.png\n',
      fields: { kind: 'places', ...declared([legacyId]) },
    });
    expect(legacy.status).toBe(201);
    expect(
      ImportManifestDetailResponseSchema.parse(await legacy.json()).data
        .stagedMediaCount
    ).toBe(1);
    expect((await fileRow(legacyId))?.isActive).toBe(false);
  });

  // Two listed files can have one filename: `POST /v2/media` stores `café.png`
  // as `caf-.png`, and an upload named before the sanitizer existed is still
  // stored as `café.png`. A CSV media column cannot say which of them it
  // means, so it is refused in every spelling and wherever it sits, with the
  // same answer whichever file is listed first.
  it('answers the same 400 in either order when a CSV media column uses a filename shared by two listed files', async () => {
    const storedId = await stageMedia(cookies.admin, 'café.png');
    const legacyId = await stageUnsanitizedMedia('café.png');
    const before = await snapshotState();
    const ambiguous = {
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [0, 1].map((index) => ({
          path: `mediaFileIds[${index}]`,
          message:
            'Ambiguous staged media filename: a CSV media column names a filename that more than one listed file has; reference these files by file id',
        })),
      },
    };
    const crowded: string[] = Array.from(
      { length: MAX_IMPORT_MEDIA_REFS_PER_ROW + 1 },
      () => randomUUID()
    );
    crowded[MAX_IMPORT_MEDIA_REFS_PER_ROW] = 'caf-.png';
    const columns: Array<[string, string]> = [
      ['spelled as stored', 'caf-.png'],
      ['spelled as sent', 'café.png'],
      ['beside a file id', `${storedId}|café.png`],
      ['inside an over-limit media cell', crowded.join('|')],
    ];
    for (const [listed, order] of [
      ['listed first', [storedId, legacyId]],
      ['listed last', [legacyId, storedId]],
    ] as const) {
      for (const [used, column] of columns) {
        const res = await postPreview(app, {
          cookie: cookies.admin,
          csvText: `name,photo\nShared Name Place,${column}\n`,
          fields: { kind: 'places', ...declared([...order]) },
        });
        expect(res.status, `${used}, ${listed}`).toBe(400);
        expect(await res.json(), `${used}, ${listed}`).toEqual(ambiguous);
      }
    }
    expect(await snapshotState()).toEqual(before);
  });

  // A file id is never ambiguous: two listed files may share a filename as
  // long as no media column uses it.
  it('holds two listed files that share a filename when the CSV names each by file id, whichever is listed first', async () => {
    const pairs: Array<[string, () => Promise<[string, string]>]> = [
      [
        'a stored name and a name from before the sanitizer',
        async () => [
          await stageMedia(cookies.admin, 'café.png'),
          await stageUnsanitizedMedia('café.png'),
        ],
      ],
      [
        'the same stored name',
        async () => [
          await stageMedia(cookies.admin, 'twin-by-id.png'),
          await stageMedia(cookies.admin, 'twin-by-id.png'),
        ],
      ],
    ];
    for (const [shared, pair] of pairs) {
      for (const reversed of [false, true]) {
        const listed = `${shared}, listed ${reversed ? 'last' : 'first'}`;
        const [first, second] = await pair();
        const res = await postPreview(app, {
          cookie: cookies.admin,
          csvText: `name,photo\nBy Id ${first},${first}\nBy Id ${second},${second}\n`,
          fields: {
            kind: 'places',
            ...declared(reversed ? [second, first] : [first, second]),
          },
        });
        expect(res.status, listed).toBe(201);
        const data = ImportManifestDetailResponseSchema.parse(
          await res.json()
        ).data;
        expect(data.canCommit, listed).toBe(true);
        expect(data.stagedMediaCount, listed).toBe(2);

        // Each row keeps the file its cell named.
        const committed = await commitManifest(cookies.admin, data.id);
        expect(committed.status, listed).toBe(200);
        const attached = await db
          .select({
            place: tables.places.name,
            fileId: tables.attachments.fileId,
          })
          .from(tables.attachments)
          .innerJoin(
            tables.places,
            eq(tables.places.id, tables.attachments.ownerId)
          )
          .where(inArray(tables.attachments.fileId, [first, second]));
        expect(
          Object.fromEntries(
            attached.map(({ place, fileId }) => [place, fileId])
          ),
          listed
        ).toEqual({
          [`By Id ${first}`]: first,
          [`By Id ${second}`]: second,
        });
        for (const fileId of [first, second]) {
          expect((await fileRow(fileId))?.isActive, listed).toBe(true);
        }
      }
    }
  });

  // A multipart media part has no file id a client could name it by, so a
  // listed file may not have its filename under either spelling: whichever
  // comes first in the request, and whatever the CSV cells say.
  it('rejects a listed file that shares a filename with a multipart media part, and rolls the part back', async () => {
    const storedId = await stageMedia(cookies.admin, 'café.png');
    const legacyId = await stageUnsanitizedMedia('café.png');
    const before = await snapshotState();
    const refused = {
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [
          {
            path: 'mediaFileIds[0]',
            message: 'Duplicate staged media filename',
          },
        ],
      },
    };
    for (const mediaFirst of [false, true]) {
      for (const [fileId, partName, cell] of [
        [legacyId, 'caf-.png', 'caf-.png'],
        [storedId, 'café.png', 'café.png'],
        // The cell names the listed file by its id: the request is still
        // refused, since the part could never be told apart from the file.
        [storedId, 'café.png', storedId],
      ] as const) {
        const res = await postPreview(app, {
          cookie: cookies.admin,
          csvText: `name,photo\nShared Part Place,${cell}\n`,
          fields: { kind: 'places', ...declared([fileId]) },
          mediaParts: [
            { filename: partName, contentType: 'image/png', bytes: PNG_BYTES },
          ],
          mediaFirst,
        });
        expect(res.status, `${partName}, media first: ${mediaFirst}`).toBe(400);
        expect(
          await res.json(),
          `${partName}, media first: ${mediaFirst}`
        ).toEqual(refused);
      }
    }
    expect(await snapshotState()).toEqual(before);
  });

  // Two multipart media parts may not share a filename either, as sent or
  // once the upload sanitizer has cleaned it: a media cell could not say
  // which of them it means, and neither can be named by file id.
  it('rejects two multipart media parts that share a filename under either spelling, and stores neither', async () => {
    const before = await snapshotState();
    const refused = {
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [{ path: 'media', message: DUPLICATE_PART_MESSAGE }],
      },
    };
    for (const [names, cell] of [
      // The sanitizer stores `café.png` as `caf-.png`.
      [['café.png', 'caf-.png'], 'caf-.png'],
      // A directory part never reaches the stored name.
      [['legacy.png', 'photos/legacy.png'], 'legacy.png'],
      // The sanitizer collapses `twin..png` to `twin.png`.
      [['twin..png', 'twin.png'], 'twin.png'],
    ] as const) {
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nTwin Part Place,${cell}\n`,
        fields: { kind: 'places' },
        mediaParts: names.map((filename) => ({
          filename,
          contentType: 'image/png',
          bytes: PNG_BYTES,
        })),
      });
      expect(res.status, names.join(' + ')).toBe(400);
      expect(await res.json(), names.join(' + ')).toEqual(refused);
    }
    expect(await snapshotState()).toEqual(before);
  });

  // The early check compares each name a part can be sent and stored under
  // with the names it has already seen, and so does the resolver: two parts
  // that only the resolver can tell share a filename (`CUT_AT_LIMIT` is
  // stored as `WHOLE_AT_LIMIT` plus a trailing space, which resolves back to
  // `WHOLE_AT_LIMIT`) are refused as the second one arrives, whichever of
  // them that is and wherever it sits in the request.
  it('answers the same 400 in either part order when two multipart media parts resolve to one filename, and stores neither', async () => {
    expect(WHOLE_AT_LIMIT).toHaveLength(179);
    const before = await snapshotState();
    const refused = {
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [{ path: 'media', message: DUPLICATE_PART_MESSAGE }],
      },
    };
    for (const mediaFirst of [false, true]) {
      for (const names of [
        [WHOLE_AT_LIMIT, CUT_AT_LIMIT],
        [CUT_AT_LIMIT, WHOLE_AT_LIMIT],
      ] as const) {
        const order = `${names.map((name) => name.length).join(' + ')}, media first: ${mediaFirst}`;
        const res = await postPreview(app, {
          cookie: cookies.editor,
          // A CSV media column names the shorter file.
          csvText: `name,photo\nTruncated Part Place,${WHOLE_AT_LIMIT}\n`,
          fields: { kind: 'places' },
          mediaParts: names.map((filename) => ({
            filename,
            contentType: 'image/png',
            bytes: PNG_BYTES,
          })),
          mediaFirst,
        });
        expect(res.status, order).toBe(400);
        expect(await res.json(), order).toEqual(refused);
      }
    }
    // Neither part was stored and no row was written for the place.
    expect(await snapshotState()).toEqual(before);
  });

  it('refuses, rather than attaching either part, when a CSV media column names one of two multipart media parts that resolve to one filename', async () => {
    const before = await snapshotState();
    for (const [used, cell] of [
      ['the shorter file', WHOLE_AT_LIMIT],
      ['the longer file as sent', CUT_AT_LIMIT],
    ] as const) {
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nTruncated Cell Place,${cell}\n`,
        fields: { kind: 'places' },
        mediaParts: [CUT_AT_LIMIT, WHOLE_AT_LIMIT].map((filename) => ({
          filename,
          contentType: 'image/png',
          bytes: PNG_BYTES,
        })),
      });
      expect(res.status, used).toBe(400);
      const body = (await res.json()) as {
        code: string;
        details: { fields: unknown[] };
      };
      expect(body.code, used).toBe('validation_error');
      expect(body.details.fields.length, used).toBeGreaterThan(0);
    }
    expect(await snapshotState()).toEqual(before);
  });

  // Staged ahead of the request, the same two names are two listed files. A
  // media column cannot say which of them it means, so it is refused with a
  // field for each file, whichever is listed first; by file id the two never
  // conflict, and each row keeps the file its cell named.
  it('refuses a CSV media column that names one of two listed files that resolve to one filename, and holds both when each is named by file id', async () => {
    const wholeId = await stageMedia(cookies.editor, WHOLE_AT_LIMIT);
    const cutId = await stageMedia(cookies.editor, CUT_AT_LIMIT);
    // The longer name is stored cut to 180 characters, trailing space
    // included: the cell's spelling of the shorter name matches both.
    expect((await fileRow(wholeId))?.originalName).toBe(WHOLE_AT_LIMIT);
    expect((await fileRow(cutId))?.originalName).toBe(`${WHOLE_AT_LIMIT} `);
    const before = await snapshotState();
    const ambiguous = {
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [0, 1].map((index) => ({
          path: `mediaFileIds[${index}]`,
          message:
            'Ambiguous staged media filename: a CSV media column names a filename that more than one listed file has; reference these files by file id',
        })),
      },
    };
    for (const order of [
      [wholeId, cutId],
      [cutId, wholeId],
    ]) {
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nTruncated Id Place,${WHOLE_AT_LIMIT}\n`,
        fields: { kind: 'places', ...declared(order) },
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(ambiguous);
    }
    // Nothing was held for the refused previews.
    expect(await snapshotState()).toEqual(before);

    const byId = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name,photo\nBy Id ${wholeId},${wholeId}\nBy Id ${cutId},${cutId}\n`,
      fields: { kind: 'places', ...declared([wholeId, cutId]) },
    });
    expect(byId.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await byId.json()
    ).data;
    expect(data.canCommit).toBe(true);
    expect(data.stagedMediaCount).toBe(2);
    const committed = await commitManifest(cookies.editor, data.id);
    expect(committed.status).toBe(200);
    const attached = await db
      .select({
        place: tables.places.name,
        fileId: tables.attachments.fileId,
      })
      .from(tables.attachments)
      .innerJoin(
        tables.places,
        eq(tables.places.id, tables.attachments.ownerId)
      )
      .where(inArray(tables.attachments.fileId, [wholeId, cutId]));
    expect(
      Object.fromEntries(attached.map(({ place, fileId }) => [place, fileId]))
    ).toEqual({
      [`By Id ${wholeId}`]: wholeId,
      [`By Id ${cutId}`]: cutId,
    });
  });

  // The early check refuses a colliding part as it arrives, so the resolver
  // never sees one. Its answer must not depend on that: an ambiguity is
  // named on every upload that has the filename, on `media` for a multipart
  // part and by position for a listed file, never on nothing.
  it('names the multipart media field when the resolver alone is given two parts under one filename', async () => {
    const service = new ImportsService(
      new HonoFoundationRepository(db),
      {
        read: async () => null,
        put: async () => ({ size: 0 }),
        delete: async () => {},
      },
      {
        deleteStorageBestEffort: async () => {},
        deleteFilesBestEffort: async () => {},
      } as unknown as MediaCleanupCoordinator,
      {}
    );
    const part = (fileId: string, rawFilename: string, originalName: string) =>
      ({
        fileId,
        storageKey: `communities/${ids.ownCommunity}/media/${fileId}`,
        rawFilename,
        originalName,
        mimeType: 'image/png',
        category: 'image',
        byteSize: PNG_BYTES.byteLength,
        checksum: sha256Hex(PNG_BYTES),
      }) as const;
    const multipartUploads = [
      part(randomUUID(), WHOLE_AT_LIMIT, WHOLE_AT_LIMIT),
      part(randomUUID(), CUT_AT_LIMIT, `${WHOLE_AT_LIMIT} `),
    ];
    const refused = {
      ok: false,
      status: 400,
      body: {
        error: 'Validation failed',
        code: 'validation_error',
        details: {
          fields: [{ path: 'media', message: DUPLICATE_PART_MESSAGE }],
        },
      },
    };
    // A cell naming the shorter file matches both parts: refused, with the
    // multipart media field named.
    const ambiguous = await service['resolveDeclaredStagedMedia']({
      communityId: ids.ownCommunity,
      actorId: 0,
      ids: [],
      mediaTokens: new Set([WHOLE_AT_LIMIT]),
      overLimitCells: [],
      multipartUploads,
    });
    expect(ambiguous).toEqual(refused);

    // One part under that filename is not ambiguous.
    const unique = await service['resolveDeclaredStagedMedia']({
      communityId: ids.ownCommunity,
      actorId: 0,
      ids: [],
      mediaTokens: new Set([WHOLE_AT_LIMIT]),
      overLimitCells: [],
      multipartUploads: multipartUploads.slice(0, 1),
    });
    expect(unique.ok).toBe(true);
  });

  it('rejects malformed mediaFileIds and an ambiguous filename with a field error, rolling back any legacy multipart media', async () => {
    const picId = await stageMedia(cookies.editor, 'valid-pic.png');
    const twinA = await stageMedia(cookies.editor, 'twin.png');
    const twinB = await stageMedia(cookies.editor, 'twin.png');
    const before = await snapshotState();
    const legacyMedia = [
      { filename: 'legacy.png', contentType: 'image/png', bytes: PNG_BYTES },
    ];

    const invalid = [
      'not-json',
      JSON.stringify({ id: picId }),
      JSON.stringify(['not-a-uuid']),
      JSON.stringify([picId, picId]),
      JSON.stringify(
        Array.from({ length: MAX_IMPORT_MEDIA_FILES + 1 }, () => randomUUID())
      ),
    ];
    for (const value of invalid) {
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nMalformed Place,${picId}\n`,
        fields: { kind: 'places', mediaFileIds: value },
        // Legacy multipart media sent alongside is rolled back, never kept.
        mediaParts: legacyMedia,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as {
        code: string;
        details: { fields: Array<{ path: string; message: string }> };
      };
      expect(body.code).toBe('validation_error');
      expect(body.details.fields).toEqual([
        { path: 'mediaFileIds', message: expect.any(String) },
      ]);
      expect(JSON.stringify(body)).not.toContain(picId);
    }

    const twins = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,photo\nTwin Place,twin.png\n',
      fields: { kind: 'places', ...declared([twinA, twinB]) },
    });
    expect(twins.status).toBe(400);
    expect(await twins.json()).toEqual({
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [
          {
            path: 'mediaFileIds[0]',
            message:
              'Ambiguous staged media filename: a CSV media column names a filename that more than one listed file has; reference these files by file id',
          },
          {
            path: 'mediaFileIds[1]',
            message:
              'Ambiguous staged media filename: a CSV media column names a filename that more than one listed file has; reference these files by file id',
          },
        ],
      },
    });

    expect(await snapshotState()).toEqual(before);
  });

  // Multipart media parts and declared file ids are capped at
  // `MAX_IMPORT_MEDIA_FILES` each, and one preview may keep no more than that
  // many files in total: a request cannot double the limit by splitting its
  // media between the two.
  it('counts multipart media and declared file ids against one file limit', async () => {
    const partCount = 50;
    const multipart = Array.from({ length: partCount }, (_, i) => ({
      filename: `mixed-part-${i}.png`,
      contentType: 'image/png',
      bytes: PNG_BYTES,
    }));
    const stageIds = async (count: number) => {
      const staged: string[] = [];
      for (let i = 0; i < count; i += 1) {
        staged.push(await stageMedia(cookies.editor, `mixed-id-${i}.png`));
      }
      return staged;
    };
    const csvFor = (fileIds: string[]) =>
      'name,photo\n' +
      [
        ...multipart.map((part, i) => `Mixed Part Place ${i},${part.filename}`),
        ...fileIds.map((fileId, i) => `Mixed Id Place ${i},${fileId}`),
      ].join('\n') +
      '\n';

    // One file over the limit: 50 parts and 51 ids. The parts were stored
    // before the ids were known to exceed it, so they are rolled back.
    const overIds = await stageIds(partCount + 1);
    const before = await snapshotState();
    const over = await postPreview(app, {
      cookie: cookies.editor,
      csvText: csvFor(overIds),
      fields: { kind: 'places', ...declared(overIds) },
      mediaParts: multipart,
    });
    expect(over.status).toBe(400);
    expect(await over.json()).toEqual({
      error: 'Validation failed',
      code: 'validation_error',
      details: {
        fields: [
          {
            path: 'mediaFileIds',
            message: `Multipart media files and mediaFileIds must total at most ${MAX_IMPORT_MEDIA_FILES} files`,
          },
        ],
      },
    });
    expect(await snapshotState()).toEqual(before);

    // Exactly the limit: 50 parts and 50 ids, every one referenced.
    const limitIds = await stageIds(partCount);
    const atLimit = await postPreview(app, {
      cookie: cookies.editor,
      csvText: csvFor(limitIds),
      fields: { kind: 'places', ...declared(limitIds) },
      mediaParts: multipart,
    });
    expect(atLimit.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await atLimit.json()
    ).data;
    expect(data.canCommit).toBe(true);
    expect(data.stagedMediaCount).toBe(MAX_IMPORT_MEDIA_FILES);
    expect(data.validRowCount).toBe(MAX_IMPORT_MEDIA_FILES);
    // Every file is held by the preview: the 50 listed uploads ...
    const held = await db
      .select({ id: tables.files.id, isActive: tables.files.isActive })
      .from(tables.files)
      .where(inArray(tables.files.id, limitIds));
    expect(held).toHaveLength(partCount);
    expect(held.every((row) => row.isActive === false)).toBe(true);
    // ... and the 50 multipart parts, which were inserted as staged rows.
    const inserted = await db
      .select({ id: tables.files.id })
      .from(tables.files)
      .where(like(tables.files.originalName, `mixed-part-%`));
    expect(inserted).toHaveLength(partCount);
  });

  it('commits on the provider-held digest without reading staged media, and refuses a digest or size that differs (GAP-06)', async () => {
    const png = sha256Hex(PNG_BYTES);
    for (const { held, status } of [
      { held: { size: PNG_BYTES.byteLength, sha256: png }, status: 200 },
      {
        held: { size: PNG_BYTES.byteLength, sha256: '0'.repeat(64) },
        status: 409,
      },
      { held: { size: PNG_BYTES.byteLength + 1, sha256: png }, status: 409 },
    ]) {
      const picId = await stageMedia(cookies.editor, 'digest-pic.png');
      const preview = await postPreview(app, {
        cookie: cookies.editor,
        csvText: `name,photo\nDigest Place ${picId},${picId}\n`,
        fields: { kind: 'places', ...declared([picId]) },
      });
      expect(preview.status).toBe(201);
      const { data } = ImportManifestDetailResponseSchema.parse(
        await preview.json()
      );
      const key = (await fileRow(picId))!.storageKey!;
      const mem = createListableMemoryStorage();
      for (const [k, entry] of memStore) mem.store.set(k, entry);
      const read = vi.fn(mem.storage.read);
      const storage: FoundationStorage = {
        ...mem.storage,
        read,
        digest: vi.fn(async () => held),
      };
      const digestApp = createHonoApp({
        repository: new HonoFoundationRepository(db),
        storage,
        mediaCleanup: new MediaCleanupCoordinator(db, storage, {
          now: () => APP_NOW,
        }),
        publicOrigin: API_ORIGIN,
        corsOrigins: [CLIENT_ORIGIN],
        secureCookies: false,
        serverSecret: makeServerSecret(),
        now: () => APP_NOW,
      });
      const res = await digestApp.request(
        `${API_ORIGIN}/v2/imports/${data.id}/commit`,
        {
          method: 'POST',
          headers: { cookie: cookies.editor, origin: CLIENT_ORIGIN },
        }
      );
      expect(res.status).toBe(status);
      expect(storage.digest).toHaveBeenCalledWith(key);
      expect(read).not.toHaveBeenCalledWith(key);
    }
  });

  it('rejects multipart media before storing a byte on the Workers runtime, while CSV-only and staged previews succeed', async () => {
    // The same storage serves both apps, so a spy on it sees every write.
    const mem = createListableMemoryStorage();
    for (const [key, entry] of memStore) mem.store.set(key, entry);
    const storage: FoundationStorage = {
      ...mem.storage,
      put: vi.fn(mem.storage.put),
    };
    const workersApp = createHonoApp({
      repository: new HonoFoundationRepository(db),
      storage,
      mediaCleanup: new MediaCleanupCoordinator(db, storage, {
        now: () => APP_NOW,
      }),
      publicOrigin: API_ORIGIN,
      corsOrigins: [CLIENT_ORIGIN],
      secureCookies: false,
      serverSecret: makeServerSecret(),
      now: () => APP_NOW,
      // The 1-import-per-day D1 cap is orthogonal here (an earlier test in
      // this file committed today) and is covered by the workerd run below.
      isWorkers: true,
      enforceD1Budget: false,
    });
    const put = vi.mocked(storage.put!);
    const legacyMedia = [
      { filename: 'legacy.png', contentType: 'image/png', bytes: PNG_BYTES },
    ];
    const manifestsBefore = (await snapshotState()).manifests.length;

    // After the CSV part ...
    put.mockClear();
    const afterCsv = await postPreview(workersApp, {
      cookie: cookies.editor,
      csvText: 'name,photo\nWorkers Legacy Place,legacy.png\n',
      fields: { kind: 'places' },
      mediaParts: legacyMedia,
    });
    expect(afterCsv.status).toBe(422);
    expect(await afterCsv.json()).toEqual({
      error: expect.stringContaining('mediaFileIds'),
      code: 'import_media_must_be_staged',
    });
    // ... and before it: no media byte is ever handed to storage.
    put.mockClear();
    const beforeCsv = await postPreview(workersApp, {
      cookie: cookies.editor,
      csvText: 'name,photo\nWorkers Legacy Place,legacy.png\n',
      fields: { kind: 'places' },
      mediaParts: legacyMedia,
      mediaFirst: true,
    });
    expect(beforeCsv.status).toBe(422);
    expect(await beforeCsv.json()).toEqual({
      error: expect.stringContaining('mediaFileIds'),
      code: 'import_media_must_be_staged',
    });
    expect(put).toHaveBeenCalledTimes(0);
    expect((await snapshotState()).manifests).toHaveLength(manifestsBefore);

    // A CSV-only preview is unaffected on Workers ...
    const csvOnly = await postPreview(workersApp, {
      cookie: cookies.editor,
      csvText: 'name\nWorkers Csv Place\n',
      fields: { kind: 'places' },
    });
    expect(csvOnly.status).toBe(201);

    // ... and staged media goes through without a multipart media part.
    const picId = await stageMedia(cookies.editor, 'workers-pic.png');
    const staged = await postPreview(workersApp, {
      cookie: cookies.editor,
      csvText: `name,photo\nWorkers Staged Place,${picId}\n`,
      fields: { kind: 'places', ...declared([picId]) },
    });
    expect(staged.status).toBe(201);
    expect(
      ImportManifestDetailResponseSchema.parse(await staged.json()).data
        .stagedMediaCount
    ).toBe(1);
    // Only the two source CSVs were written; never a media object.
    expect(put).toHaveBeenCalledTimes(2);
    for (const [key] of put.mock.calls) {
      expect(key).toContain('/imports/');
    }
  });
});

describe('POST /v2/imports/preview staged media on the D1 batch path (#282)', () => {
  async function setupD1App(hooks?: {
    onBeforeBatch?: (queries: string[]) => Promise<void>;
  }) {
    const d1 = createFakeD1(hooks);
    const now = new Date('2026-06-15T12:00:00.000Z');
    const d1Tables = tablesFor(d1.db);
    const seed = await argon2Seed(TEST_DERIVED_KEY);
    await d1.db.insert(d1Tables.communities).values({
      name: 'D1 Staged Import',
      slug: 'd1-staged-import',
      publicStories: false,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    await d1.db.insert(d1Tables.users).values({
      email: 'd1-staged-editor@example.test',
      username: 'd1_staged_editor',
      ...deriveUserIdentityColumns({
        email: 'd1-staged-editor@example.test',
        username: 'd1_staged_editor',
      }),
      firstName: 'D1',
      lastName: 'Staged',
      ...seed,
      role: 'editor',
      communityId: 1,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    const d1Mem = createListableMemoryStorage();
    const d1App = createHonoApp({
      repository: new HonoFoundationRepository(d1.db),
      storage: d1Mem.storage,
      mediaCleanup: new MediaCleanupCoordinator(d1.db, d1Mem.storage, {
        now: () => now,
      }),
      publicOrigin: API_ORIGIN,
      corsOrigins: [CLIENT_ORIGIN],
      secureCookies: false,
      serverSecret: makeServerSecret(),
      now: () => now,
    });
    const loginRes = await d1App.request(`${API_ORIGIN}/v2/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identifier: 'd1-staged-editor@example.test',
        communitySlug: 'd1-staged-import',
        derivedKey: TEST_DERIVED_KEY,
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    return { d1, d1Tables, d1Mem, d1App, cookie };
  }

  async function stageOnD1(d1App: App, cookie: string, filename: string) {
    const res = await rawUpload(d1App, cookie, filename);
    expect(res.status).toBe(201);
    return MediaUploadResponseSchema.parse(await res.json()).data.id;
  }

  it('holds every staged upload inside the bound-parameter limit and activates them on commit', async () => {
    // 73 ids crosses the 70-id adoption chunk boundary of the D1 batch.
    const count = 73;
    const { d1, d1Tables, d1Mem, d1App, cookie } = await setupD1App();
    try {
      const fileIds: string[] = [];
      for (let i = 0; i < count; i += 1) {
        fileIds.push(await stageOnD1(d1App, cookie, `bulk-${i}.png`));
      }
      const keysWithUploads = d1Mem.store.size;
      d1.boundParams.length = 0;

      const preview = await postPreview(d1App, {
        cookie,
        csvText:
          'name,photo\n' +
          fileIds.map((id, i) => `Bulk Place ${i},${id}\n`).join(''),
        fields: { kind: 'places', ...declared(fileIds) },
      });
      expect(preview.status).toBe(201);
      const data = ImportManifestDetailResponseSchema.parse(
        await preview.json()
      ).data;
      expect(data.stagedMediaCount).toBe(count);
      expect(Math.max(...d1.boundParams)).toBeLessThanOrEqual(100);
      // The preview added exactly one object: its source CSV.
      expect(d1Mem.store.size).toBe(keysWithUploads + 1);

      const heldRows = () =>
        d1.db
          .select({ id: d1Tables.files.id, isActive: d1Tables.files.isActive })
          .from(d1Tables.files)
          .where(inArray(d1Tables.files.id, fileIds));
      const held = await heldRows();
      expect(held).toHaveLength(count);
      expect(held.every((row) => Number(row.isActive) === 0)).toBe(true);

      const committed = await d1App.request(
        `${API_ORIGIN}/v2/imports/${data.id}/commit`,
        { method: 'POST', headers: { cookie, origin: CLIENT_ORIGIN } }
      );
      expect(committed.status).toBe(200);
      const activated = await heldRows();
      expect(activated).toHaveLength(count);
      expect(activated.every((row) => Number(row.isActive) === 1)).toBe(true);
    } finally {
      d1.sqlite.close();
    }
  });

  it('lets exactly one of two concurrent previews hold the same staged upload', async () => {
    let raceActive = false;
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { d1, d1Tables, d1Mem, d1App, cookie } = await setupD1App({
      onBeforeBatch: async () => {
        if (!raceActive) return;
        arrived += 1;
        if (arrived >= 2) {
          raceActive = false;
          release();
        } else {
          await gate;
        }
      },
    });
    try {
      const contestedId = await stageOnD1(d1App, cookie, 'contested-pic.png');
      const keysWithUpload = d1Mem.store.size;

      raceActive = true;
      const [raceA, raceB] = await Promise.all([
        postPreview(d1App, {
          cookie,
          csvFilename: 'race-a.csv',
          csvText: `name,photo\nRace Place A,${contestedId}\n`,
          fields: { kind: 'places', ...declared([contestedId]) },
        }),
        postPreview(d1App, {
          cookie,
          csvFilename: 'race-b.csv',
          csvText: `name,photo\nRace Place B,${contestedId}\n`,
          fields: { kind: 'places', ...declared([contestedId]) },
        }),
      ]);
      const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 404]);
      const loser = raceA.status === 404 ? raceA : raceB;
      expect(await loser.json()).toEqual(NOT_FOUND);

      const manifests = await d1.db
        .select({
          id: d1Tables.importManifests.id,
          status: d1Tables.importManifests.status,
        })
        .from(d1Tables.importManifests);
      expect(manifests).toHaveLength(1);
      expect(manifests[0]?.status).toBe('previewed');
      // The loser's source CSV was rolled back; the winner stored one object.
      expect(d1Mem.store.size).toBe(keysWithUpload + 1);
      const [contestedRow] = await d1.db
        .select({ isActive: d1Tables.files.isActive })
        .from(d1Tables.files)
        .where(eq(d1Tables.files.id, contestedId));
      expect(Number(contestedRow?.isActive)).toBe(0);
      // The loser left no source CSV row behind either: only the winner's.
      expect(await previewWrites({ d1, d1Tables })).toEqual({
        csvRows: [expect.anything()],
        manifests: [expect.anything()],
        audits: [expect.anything()],
      });
    } finally {
      release();
      d1.sqlite.close();
    }
  });

  /**
   * Rows only a persisted preview writes: its source CSV file row, its
   * manifest and its `import.preview` audit entry.
   */
  async function previewWrites(context: {
    d1: ReturnType<typeof createFakeD1>;
    d1Tables: ReturnType<typeof tablesFor>;
  }) {
    const { d1, d1Tables } = context;
    const csvRows = await d1.db
      .select({ id: d1Tables.files.id })
      .from(d1Tables.files)
      .where(like(d1Tables.files.path, 'communities/%/imports/%'));
    const manifests = await d1.db
      .select({ id: d1Tables.importManifests.id })
      .from(d1Tables.importManifests);
    const audits = await d1.db
      .select({ id: d1Tables.auditEntries.id })
      .from(d1Tables.auditEntries)
      .where(eq(d1Tables.auditEntries.action, 'import.preview'));
    return { csvRows, manifests, audits };
  }

  /** `is_active` per upload id: `1` is the uploader's staging upload, `0` held. */
  async function uploadStates(
    context: {
      d1: ReturnType<typeof createFakeD1>;
      d1Tables: ReturnType<typeof tablesFor>;
    },
    fileIds: string[]
  ) {
    const { d1, d1Tables } = context;
    const rows = await d1.db
      .select({ id: d1Tables.files.id, isActive: d1Tables.files.isActive })
      .from(d1Tables.files)
      .where(inArray(d1Tables.files.id, fileIds));
    return Object.fromEntries(
      rows.map((row) => [row.id, Number(row.isActive)])
    );
  }

  /**
   * Change the database after the service resolved the declared uploads and
   * before the preview's D1 batch runs. The change fires once, for the batch
   * that inserts the manifest, so requests made inside it never retrigger it.
   */
  async function setupD1AppWithBatchMutation() {
    let mutate: (() => Promise<void>) | undefined;
    const state = { mutated: false };
    const context = await setupD1App({
      onBeforeBatch: async (queries) => {
        const run = mutate;
        if (
          !run ||
          !queries.some((query) => query.includes('"import_manifests"'))
        ) {
          return;
        }
        mutate = undefined;
        state.mutated = true;
        await run();
      },
    });
    return {
      ...context,
      state,
      beforePreviewBatch: (mutation: () => Promise<void>) => {
        mutate = mutation;
      },
    };
  }

  // A D1 batch is one transaction, but a statement that matches no row is no
  // error: the batch still commits what ran before it. So a preview denied
  // after its reads must not have written anything either.

  it('writes nothing when a declared upload is attached after the preview resolved it', async () => {
    const context = await setupD1AppWithBatchMutation();
    const { d1, d1Tables, d1Mem, d1App, cookie, state, beforePreviewBatch } =
      context;
    try {
      const keptId = await stageOnD1(d1App, cookie, 'still-adoptable.png');
      const lostId = await stageOnD1(d1App, cookie, 'attached-later.png');
      const now = new Date('2026-06-15T12:00:00.000Z');
      const [owner] = await d1.db
        .insert(d1Tables.places)
        .values({
          name: 'Attachment Owner',
          communityId: 1,
          latitude: 1.5,
          longitude: 2.5,
          isRestricted: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: d1Tables.places.id });
      const keysWithUploads = d1Mem.store.size;

      beforePreviewBatch(async () => {
        const attach = await d1App.request(`${API_ORIGIN}/v2/attachments`, {
          method: 'POST',
          headers: {
            cookie,
            origin: CLIENT_ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            fileId: lostId,
            ownerType: 'place',
            ownerId: owner?.id,
            role: 'place_photo',
          }),
        });
        expect(attach.status).toBe(201);
      });

      const preview = await postPreview(d1App, {
        cookie,
        csvText: `name,photo\nKept Place,${keptId}\nLost Place,${lostId}\n`,
        fields: { kind: 'places', ...declared([keptId, lostId]) },
      });
      // One upload became unadoptable between the service's read and the
      // batch; the other is still exactly as adoptable as before.
      expect(state.mutated).toBe(true);
      expect(preview.status).toBe(404);
      expect(await preview.json()).toEqual(NOT_FOUND);
      expect(await uploadStates(context, [keptId, lostId])).toEqual({
        [keptId]: 1,
        [lostId]: 1,
      });
      expect(await previewWrites(context)).toEqual({
        csvRows: [],
        manifests: [],
        audits: [],
      });
      // The preview's source CSV bytes were not kept either.
      expect(d1Mem.store.size).toBe(keysWithUploads);
    } finally {
      d1.sqlite.close();
    }
  });

  // The other side of that race. The attach resolved the upload while it was
  // an active staging upload, and a preview held it before the attach's batch
  // ran. The relation and its success audit are two statements of one batch,
  // so each must refuse on its own.
  it('answers 404 and writes nothing for an attach whose upload a preview held after the attach resolved it', async () => {
    const race: {
      cookie: string;
      picId: string;
      armed: boolean;
      target?: App;
      preview?: Response;
    } = { cookie: '', picId: '', armed: false };
    const context = await setupD1App({
      onBeforeBatch: async (queries) => {
        if (
          !race.armed ||
          !race.target ||
          !queries.some((query) => query.includes('into "attachments"'))
        ) {
          return;
        }
        race.armed = false;
        race.preview = await postPreview(race.target, {
          cookie: race.cookie,
          csvText: `name,photo\nHeld First Place,${race.picId}\n`,
          fields: { kind: 'places', ...declared([race.picId]) },
        });
      },
    });
    const { d1, d1Tables, d1App, cookie } = context;
    race.cookie = cookie;
    race.target = d1App;
    try {
      race.picId = await stageOnD1(d1App, cookie, 'held-before-attach.png');
      const now = new Date('2026-06-15T12:00:00.000Z');
      const [owner] = await d1.db
        .insert(d1Tables.places)
        .values({
          name: 'Attachment Owner',
          communityId: 1,
          latitude: 1.5,
          longitude: 2.5,
          isRestricted: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: d1Tables.places.id });

      race.armed = true;
      const attach = await d1App.request(`${API_ORIGIN}/v2/attachments`, {
        method: 'POST',
        headers: {
          cookie,
          origin: CLIENT_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          fileId: race.picId,
          ownerType: 'place',
          ownerId: owner?.id,
          role: 'place_photo',
        }),
      });
      expect(race.preview?.status).toBe(201);
      expect(attach.status).toBe(404);
      expect(await attach.json()).toEqual(NOT_FOUND);

      // Nothing was attached to the upload ...
      expect(
        await d1.db
          .select({ id: d1Tables.attachments.id })
          .from(d1Tables.attachments)
      ).toEqual([]);
      // ... which the preview alone holds ...
      expect(await uploadStates(context, [race.picId])).toEqual({
        [race.picId]: 0,
      });
      const manifests = await d1.db
        .select({
          status: d1Tables.importManifests.status,
          stagedFileIds: d1Tables.importManifests.stagedFileIds,
        })
        .from(d1Tables.importManifests);
      expect(manifests).toHaveLength(1);
      expect(manifests[0]?.status).toBe('previewed');
      const stagedIds: unknown = manifests[0]?.stagedFileIds;
      expect(
        typeof stagedIds === 'string' ? JSON.parse(stagedIds) : stagedIds
      ).toEqual([race.picId]);
      // ... and the attach left a denied audit entry, never a success one.
      const attachAudits = await d1.db
        .select({ outcome: d1Tables.auditEntries.outcome })
        .from(d1Tables.auditEntries)
        .where(
          and(
            eq(d1Tables.auditEntries.action, 'attachment.create'),
            like(d1Tables.auditEntries.resourceIds, `%${race.picId}%`)
          )
        );
      expect(attachAudits).toEqual([{ outcome: 'denied' }]);
    } finally {
      d1.sqlite.close();
    }
  });

  it('writes nothing when a declared upload is made inactive after the preview resolved it', async () => {
    const context = await setupD1AppWithBatchMutation();
    const { d1, d1Tables, d1Mem, d1App, cookie, state, beforePreviewBatch } =
      context;
    try {
      const keptId = await stageOnD1(d1App, cookie, 'kept-active.png');
      const lostId = await stageOnD1(d1App, cookie, 'made-inactive.png');
      const keysWithUploads = d1Mem.store.size;
      beforePreviewBatch(async () => {
        await d1.db
          .update(d1Tables.files)
          .set({ isActive: false })
          .where(eq(d1Tables.files.id, lostId));
      });

      const preview = await postPreview(d1App, {
        cookie,
        csvText: `name,photo\nKept Place,${keptId}\nLost Place,${lostId}\n`,
        fields: { kind: 'places', ...declared([keptId, lostId]) },
      });
      expect(state.mutated).toBe(true);
      // An upload that was already inactive is not taken for one the batch
      // holds: the preview is refused and the other upload is left alone.
      expect(preview.status).toBe(404);
      expect(await preview.json()).toEqual(NOT_FOUND);
      expect(await uploadStates(context, [keptId, lostId])).toEqual({
        [keptId]: 1,
        [lostId]: 0,
      });
      expect(await previewWrites(context)).toEqual({
        csvRows: [],
        manifests: [],
        audits: [],
      });
      expect(d1Mem.store.size).toBe(keysWithUploads);
    } finally {
      d1.sqlite.close();
    }
  });

  it('writes nothing when the caller loses the editor role after the preview resolved its uploads', async () => {
    const context = await setupD1AppWithBatchMutation();
    const { d1, d1Tables, d1Mem, d1App, cookie, state, beforePreviewBatch } =
      context;
    try {
      const firstId = await stageOnD1(d1App, cookie, 'demoted-first.png');
      const secondId = await stageOnD1(d1App, cookie, 'demoted-second.png');
      const keysWithUploads = d1Mem.store.size;
      beforePreviewBatch(async () => {
        await d1.db
          .update(d1Tables.users)
          .set({ role: 'viewer' })
          .where(eq(d1Tables.users.email, 'd1-staged-editor@example.test'));
      });

      const preview = await postPreview(d1App, {
        cookie,
        csvText: `name,photo\nFirst Place,${firstId}\nSecond Place,${secondId}\n`,
        fields: { kind: 'places', ...declared([firstId, secondId]) },
      });
      expect(state.mutated).toBe(true);
      expect(preview.status).toBe(403);
      expect(await preview.json()).toEqual({ error: 'Forbidden' });
      expect(await uploadStates(context, [firstId, secondId])).toEqual({
        [firstId]: 1,
        [secondId]: 1,
      });
      expect(await previewWrites(context)).toEqual({
        csvRows: [],
        manifests: [],
        audits: [],
      });
      expect(d1Mem.store.size).toBe(keysWithUploads);
    } finally {
      d1.sqlite.close();
    }
  });

  it('writes nothing when the open-preview cap is reached after the preview resolved its uploads', async () => {
    const context = await setupD1AppWithBatchMutation();
    const { d1, d1Tables, d1Mem, d1App, cookie, state, beforePreviewBatch } =
      context;
    try {
      const firstId = await stageOnD1(d1App, cookie, 'capped-first.png');
      const secondId = await stageOnD1(d1App, cookie, 'capped-second.png');
      const keysWithUploads = d1Mem.store.size;
      beforePreviewBatch(async () => {
        for (let i = 0; i < MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY; i += 1) {
          const filler = await postPreview(d1App, {
            cookie,
            csvFilename: `filler-${i}.csv`,
            csvText: `name\nFiller Place ${i}\n`,
            fields: { kind: 'places' },
          });
          expect(filler.status).toBe(201);
        }
      });

      const preview = await postPreview(d1App, {
        cookie,
        csvText: `name,photo\nFirst Place,${firstId}\nSecond Place,${secondId}\n`,
        fields: { kind: 'places', ...declared([firstId, secondId]) },
      });
      expect(state.mutated).toBe(true);
      expect(preview.status).toBe(429);
      expect(await uploadStates(context, [firstId, secondId])).toEqual({
        [firstId]: 1,
        [secondId]: 1,
      });
      // Exactly the previews that filled the cap were persisted.
      const writes = await previewWrites(context);
      expect(writes.csvRows).toHaveLength(
        MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY
      );
      expect(writes.manifests).toHaveLength(
        MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY
      );
      expect(writes.audits).toHaveLength(
        MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY
      );
      expect(d1Mem.store.size).toBe(
        keysWithUploads + MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY
      );
    } finally {
      d1.sqlite.close();
    }
  });

  it('keeps an unattached upload that a preview names by UUID without listing it, and reclaims it once that preview is discarded (#326)', async () => {
    // The preview's normalized rows are what the sweep reads, on the D1 batch
    // path too: the D1 branch deletes in a batch with its surviving-row
    // lookup, and must keep the upload while the preview is open.
    const { d1, d1Tables, d1Mem, d1App, cookie } = await setupD1App();
    try {
      const namedId = await stageOnD1(d1App, cookie, 'named-pic.png');
      const preview = await postPreview(d1App, {
        cookie,
        csvText: `name,photo\nNamed Place,${namedId}\n`,
        fields: { kind: 'places' },
      });
      expect(preview.status).toBe(201);
      const namedKey = `communities/1/media/${namedId}`;
      expect(d1Mem.store.has(namedKey)).toBe(true);
      const unheldId = await stageOnD1(d1App, cookie, 'unheld-pic.png');
      const unheldKey = `communities/1/media/${unheldId}`;
      const cleanup = new MediaCleanupCoordinator(d1.db, d1Mem.storage);
      const olderThan = new Date('2030-01-01T00:00:00.000Z');
      const fileRow = async (fileId: string) =>
        (
          await d1.db
            .select({ id: d1Tables.files.id })
            .from(d1Tables.files)
            .where(eq(d1Tables.files.id, fileId))
        )[0];

      expect(
        await cleanup.sweepUnreferencedFiles({
          fileIds: [namedId, unheldId],
          olderThan,
        })
      ).toEqual({ deletedCount: 1, failedCount: 0 });
      expect(await fileRow(unheldId)).toBeUndefined();
      expect(d1Mem.store.has(unheldKey)).toBe(false);
      expect(await fileRow(namedId)).toBeDefined();
      expect(d1Mem.store.has(namedKey)).toBe(true);

      const data = ImportManifestDetailResponseSchema.parse(
        await preview.json()
      ).data;
      const discarded = await d1App.request(
        `${API_ORIGIN}/v2/imports/${data.id}`,
        {
          method: 'DELETE',
          headers: { cookie, origin: CLIENT_ORIGIN },
        }
      );
      expect(discarded.status).toBe(200);
      expect(await fileRow(namedId)).toBeDefined();
      expect(
        await cleanup.sweepUnreferencedFiles({ fileIds: [namedId], olderThan })
      ).toEqual({ deletedCount: 1, failedCount: 0 });
      expect(await fileRow(namedId)).toBeUndefined();
      expect(d1Mem.store.has(namedKey)).toBe(false);
    } finally {
      d1.sqlite.close();
    }
  });

  // The other side of that hold. A preview resolves the upload a media cell
  // names by UUID before its batch runs, and no manifest names the upload
  // until the batch commits: the unreferenced-file sweep takes an unattached
  // one in between. A statement that matches no row is no error in a D1
  // batch, so the refusal has to come from the batch's own guard: the sweep
  // runs after the preview's last read and before the batch.
  it('writes nothing and answers 409 when the sweep reclaims an upload the preview names before the preview’s batch (#326)', async () => {
    const context = await setupD1AppWithBatchMutation();
    const { d1, d1Mem, d1App, cookie, state, beforePreviewBatch } = context;
    try {
      const namedId = await stageOnD1(d1App, cookie, 'swept-pic.png');
      const namedKey = `communities/1/media/${namedId}`;
      const keysWithUploads = d1Mem.store.size;
      beforePreviewBatch(async () => {
        expect(
          await new MediaCleanupCoordinator(
            d1.db,
            d1Mem.storage
          ).sweepUnreferencedFiles({
            fileIds: [namedId],
            olderThan: SWEEP_OLDER_THAN,
          })
        ).toEqual({ deletedCount: 1, failedCount: 0 });
      });

      const preview = await postPreview(d1App, {
        cookie,
        csvText: `name,photo\nSwept Place,${namedId}\n`,
        fields: { kind: 'places' },
      });
      expect(state.mutated).toBe(true);
      expect(preview.status).toBe(409);
      expect(await preview.json()).toEqual(NAMED_FILE_UNAVAILABLE);

      // The sweep took the upload with its bytes, and the preview persisted
      // nothing that names it: no source CSV row, manifest or audit entry.
      expect(d1Mem.store.has(namedKey)).toBe(false);
      expect(await previewWrites(context)).toEqual({
        csvRows: [],
        manifests: [],
        audits: [],
      });
      // The preview's own source CSV bytes were not kept either.
      expect(d1Mem.store.size).toBe(keysWithUploads - 1);
    } finally {
      d1.sqlite.close();
    }
  });
});

describe('POST /v2/imports/preview staged media on workerd D1/R2 (#282)', () => {
  it('stages media through raw POST /v2/media, previews by file id, commits, and never takes multipart media', async () => {
    const mf = startWorkerRuntime(
      await bundleWorkerModule(
        `import worker from './src/worker.js'; export default worker;`
      ),
      {
        ENVIRONMENT: 'test',
        AUTH_SERVER_SECRET: randomBytes(24).toString('hex'),
        // Direct uploads need R2 S3 credentials: per-run random, never literals.
        R2_ACCOUNT_ID: randomBytes(8).toString('hex'),
        R2_ACCESS_KEY_ID: randomBytes(10).toString('hex'),
        R2_SECRET_ACCESS_KEY: randomBytes(20).toString('hex'),
        R2_BUCKET_NAME: 'media-test',
      }
    );
    try {
      const d1 = await mf.getD1Database('DB');
      const bucket = await mf.getR2Bucket('MEDIA');
      await applyD1Migrations(d1);
      const token = randomBytes(32).toString('hex');
      await d1.batch([
        d1.prepare(
          "INSERT INTO communities(id,name,slug,created_at,updated_at) VALUES(1,'Worker Import','worker-import',0,0)"
        ),
        d1.prepare(
          "INSERT INTO users(id,email,password_hash,first_name,last_name,role,community_id,created_at,updated_at) VALUES(1,'weditor@example.org','source-hash','Worker','Editor','editor',1,0,0)"
        ),
        d1
          .prepare(
            'INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES(?,?,1,?)'
          )
          .bind(
            randomUUID(),
            sha256Hex(new TextEncoder().encode(token)),
            Date.now() + 3_600_000
          ),
      ]);
      const cookie = `ts_session=${token}`;
      const post = (
        path: string,
        headers: Record<string, string>,
        body?: Uint8Array
      ) =>
        mf.dispatchFetch(`${WORKER_ORIGIN}${path}`, {
          method: 'POST',
          headers: { cookie, origin: WORKER_ORIGIN, ...headers },
          body,
        });
      const keys = async (prefix: string) =>
        (await bucket.list({ prefix })).objects
          .map((object) => object.key)
          .sort();

      // 1. Stage the media: R2 verifies the client digest outside Worker CPU.
      const staged = await post(
        '/v2/media?filename=worker-pic.png',
        {
          'content-type': 'image/png',
          'content-length': String(PNG_BYTES.byteLength),
          'x-content-sha256': sha256Hex(PNG_BYTES),
        },
        PNG_BYTES
      );
      expect(staged.status).toBe(201);
      const picId = MediaUploadResponseSchema.parse(await staged.json()).data
        .id;
      const mediaKey = `communities/1/media/${picId}`;
      expect(await keys('communities/1/media/')).toEqual([mediaKey]);
      const checksumRow = await d1
        .prepare('SELECT checksum FROM files WHERE id = ?')
        .bind(picId)
        .first<{ checksum: string | null }>();
      expect(checksumRow?.checksum).toBe(sha256Hex(PNG_BYTES));

      // 2. Multipart media is refused before any byte is stored.
      const legacy = buildPreviewForm({
        csvText: 'name,photo\nWorker Legacy Place,worker-pic.png\n',
        fields: { kind: 'places' },
        mediaParts: [
          {
            filename: 'worker-pic.png',
            contentType: 'image/png',
            bytes: PNG_BYTES,
          },
        ],
      });
      const legacyRes = await post(
        '/v2/imports/preview',
        { 'content-type': legacy.contentTypeHeader },
        legacy.bytes
      );
      expect(legacyRes.status).toBe(422);
      expect(await legacyRes.json()).toEqual({
        error: expect.stringContaining('mediaFileIds'),
        code: 'import_media_must_be_staged',
      });
      expect(await keys('communities/')).toEqual([mediaKey]);
      expect(
        await d1.prepare('SELECT COUNT(*) AS n FROM import_manifests').first<{
          n: number;
        }>()
      ).toEqual({ n: 0 });

      // 3. The preview carries only the CSV and the staged file id.
      const form = buildPreviewForm({
        csvText: `name,photo\nWorker Staged Place,${picId}\n`,
        fields: { kind: 'places', ...declared([picId]) },
      });
      const preview = await post(
        '/v2/imports/preview',
        { 'content-type': form.contentTypeHeader },
        form.bytes
      );
      expect(preview.status).toBe(201);
      const data = ImportManifestDetailResponseSchema.parse(
        await preview.json()
      ).data;
      expect(data.stagedMediaCount).toBe(1);
      expect(data.canCommit).toBe(true);
      expect(await keys('communities/1/media/')).toEqual([mediaKey]);
      expect(await keys('communities/1/imports/')).toHaveLength(1);
      // The held row is inactive and unreachable until commit.
      expect(
        await d1
          .prepare('SELECT is_active FROM files WHERE id = ?')
          .bind(picId)
          .first<{ is_active: number }>()
      ).toEqual({ is_active: 0 });
      expect(
        (
          await mf.dispatchFetch(`${WORKER_ORIGIN}/v2/media/${picId}`, {
            headers: { cookie },
          })
        ).status
      ).toBe(404);

      // R2 holds the digest of a verified put, which is what commit compares.
      const sha256Of = async (key: string) => {
        const digest = (await bucket.head(key))?.checksums.sha256;
        return digest ? Buffer.from(digest).toString('hex') : null;
      };
      expect(await sha256Of(mediaKey)).toBe(sha256Hex(PNG_BYTES));
      // The adapter must report it: on null, commit would silently hash the
      // body instead and every assertion below would still pass.
      expect(
        await createR2Storage(
          bucket as unknown as Parameters<typeof createR2Storage>[0]
        ).digest!(mediaKey)
      ).toEqual({ size: PNG_BYTES.byteLength, sha256: sha256Hex(PNG_BYTES) });

      // Same-size overwrites of held bytes are refused, whether the new object
      // carries its own digest or none (commit then reads the body).
      const tampered = Uint8Array.from(PNG_BYTES);
      tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
      for (const [index, sha256] of [
        sha256Hex(tampered),
        undefined,
      ].entries()) {
        const upload = await post(
          `/v2/media?filename=tampered-${index}.png`,
          {
            'content-type': 'image/png',
            'content-length': String(PNG_BYTES.byteLength),
            'x-content-sha256': sha256Hex(PNG_BYTES),
          },
          PNG_BYTES
        );
        expect(upload.status).toBe(201);
        const id = MediaUploadResponseSchema.parse(await upload.json()).data.id;
        const tamperForm = buildPreviewForm({
          csvText: `name,photo\nTampered Place ${index},${id}\n`,
          fields: { kind: 'places', ...declared([id]) },
        });
        const tamperPreview = await post(
          '/v2/imports/preview',
          { 'content-type': tamperForm.contentTypeHeader },
          tamperForm.bytes
        );
        expect(tamperPreview.status).toBe(201);
        const manifest = ImportManifestDetailResponseSchema.parse(
          await tamperPreview.json()
        ).data;
        await bucket.put(
          `communities/1/media/${id}`,
          tampered,
          sha256 ? { sha256 } : {}
        );
        expect(
          (await post(`/v2/imports/${manifest.id}/commit`, {})).status
        ).toBe(409);
        expect(await keys('communities/1/media/')).toEqual([mediaKey]);
      }
      expect(
        await d1.prepare('SELECT COUNT(*) AS n FROM places').first<{
          n: number;
        }>()
      ).toEqual({ n: 0 });

      // 4. Commit activates the same row; the bytes were stored exactly once.
      const committed = await post(`/v2/imports/${data.id}/commit`, {});
      expect(committed.status).toBe(200);
      expect(
        await d1
          .prepare('SELECT is_active FROM files WHERE id = ?')
          .bind(picId)
          .first<{ is_active: number }>()
      ).toEqual({ is_active: 1 });
      const served = await mf.dispatchFetch(
        `${WORKER_ORIGIN}/v2/media/${picId}`,
        { headers: { cookie } }
      );
      expect(served.status).toBe(200);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG_BYTES);
      expect(await keys('communities/1/media/')).toEqual([mediaKey]);

      // 5. A direct upload completed on Workers: R2 multipart object, no
      // checksum. The preview binds it by key, size and ETag. The presigned
      // S3 host is unreachable here, so the binding plays R2's part endpoint.
      const json = (path: string, body: unknown) =>
        post(
          path,
          { 'content-type': 'application/json' },
          new TextEncoder().encode(JSON.stringify(body))
        );
      const previewDirect = async (name: string) => {
        const create = await json('/v2/media/uploads', {
          filename: `${name}.png`,
          contentType: 'image/png',
          size: PNG_BYTES.byteLength,
          sha256: sha256Hex(PNG_BYTES),
          partSha256: [sha256Hex(PNG_BYTES)],
        });
        expect(create.status).toBe(201);
        const session = DirectUploadSessionResponseSchema.parse(
          await create.json()
        ).data;
        const url = new URL(session.parts[0]!.url);
        const key = decodeURIComponent(
          url.pathname.slice('/media-test/'.length)
        );
        const part = await bucket
          .resumeMultipartUpload(key, url.searchParams.get('uploadId')!)
          .uploadPart(1, PNG_BYTES);
        const done = await json(`/v2/media/uploads/${session.id}/complete`, {
          parts: [{ partNumber: 1, etag: part.etag }],
        });
        expect(done.status).toBe(201);
        const uploaded = MediaUploadResponseSchema.parse(
          await done.json()
        ).data;
        expect(uploaded.checksum).toBeNull();
        const directForm = buildPreviewForm({
          csvText: `name,photo\n${name},${uploaded.id}\n`,
          fields: { kind: 'places', ...declared([uploaded.id]) },
        });
        const res = await post(
          '/v2/imports/preview',
          { 'content-type': directForm.contentTypeHeader },
          directForm.bytes
        );
        expect(res.status).toBe(201);
        const manifest = ImportManifestDetailResponseSchema.parse(
          await res.json()
        ).data;
        return { id: uploaded.id, key, manifestId: manifest.id };
      };
      // One import commit per day on this profile: age out the one above.
      await d1
        .prepare(
          'UPDATE import_manifests SET committed_at = 0 WHERE committed_at IS NOT NULL'
        )
        .run();

      const replaced = await previewDirect('replaced');
      const overwrite = await bucket.createMultipartUpload(replaced.key);
      await overwrite.complete([await overwrite.uploadPart(1, tampered)]);
      expect(
        (await post(`/v2/imports/${replaced.manifestId}/commit`, {})).status
      ).toBe(409);

      const kept = await previewDirect('kept');
      expect(
        (await post(`/v2/imports/${kept.manifestId}/commit`, {})).status
      ).toBe(200);
      expect(
        await d1
          .prepare('SELECT is_active, checksum FROM files WHERE id = ?')
          .bind(kept.id)
          .first()
      ).toEqual({ is_active: 1, checksum: null });
    } finally {
      await mf.dispose();
    }
  });
});
