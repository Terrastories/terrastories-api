/**
 * Focused contract, staging-isolation, D1 budget/batch, security, and
 * negative tests for Slice 12 `POST /v2/imports/preview` (#123, #197).
 */
import { assertPutSha256, rawUploadRequest } from '../helpers/raw-upload.js';
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  vi,
} from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { and, eq } from 'drizzle-orm';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from './auth-test-utils.js';
import { tablesFor } from '../../src/db/dialect.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { ImportsRepository } from '../../src/repositories/imports.repository.js';
import { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';
import type { FoundationStorage } from '../../src/services/hono-foundation.service.js';
import {
  ImportManifestDetailResponseSchema,
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_PREVIEW_DESCRIPTION_CHARS,
  MAX_IMPORT_PREVIEW_SAMPLE_ROWS,
  MAX_IMPORT_ROW_ERRORS,
  MAX_IMPORT_STORY_EDGES_PER_ROW,
  MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY,
} from '../../src/shared/schemas/imports.js';
import { MediaUploadResponseSchema } from '../../src/shared/schemas/media-v2.js';
import {
  MAX_CSV_CELL_LENGTH,
  MAX_CSV_ROWS,
} from '../../src/shared/utils/csv-parser.js';
import { deriveUserIdentityColumns } from '../../src/shared/utils/derived-columns.js';
import { validateContentFreeAuditEntry } from '../../src/shared/utils/audit-entry.js';
import {
  D1_MAX_STATEMENT_BYTES,
  planImportCommit,
} from '../../src/shared/utils/import-commit-plan.js';

const sqlite = new Sqlite(':memory:');
sqlite.pragma('foreign_keys = ON');
const db = drizzle(sqlite);
const tables = tablesFor(db);

const TEST_DERIVED_KEY = makeDerivedKey();
const API_ORIGIN = 'https://api.example.test';
const CLIENT_ORIGIN = 'https://app.example.test';
const FOREIGN_ORIGIN = 'https://evil.invalid';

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

function createListableMemoryStorage(): {
  store: Map<
    string,
    { bytes: Uint8Array; contentType?: string; uploaded: Date }
  >;
  storage: FoundationStorage;
} {
  const store = new Map<
    string,
    { bytes: Uint8Array; contentType?: string; uploaded: Date }
  >();
  const storage: FoundationStorage = {
    async read(storageKey, range) {
      const entry = store.get(storageKey);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        body: range
          ? entry.bytes.subarray(range.start, range.end + 1)
          : entry.bytes,
      };
    },
    async put(storageKey, stream, opts) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      assertPutSha256(merged, opts?.sha256);
      store.set(storageKey, {
        bytes: merged,
        contentType: opts.contentType,
        uploaded: new Date('2026-06-01T12:00:00.000Z'),
      });
      return { size: total };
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

function buildImportMultipart(options: {
  csvFilename?: string;
  csvContentType?: string;
  csvBytes?: Uint8Array;
  includeCsv?: boolean;
  fields?: Record<string, string>;
  mediaParts?: Array<{
    fieldName?: string;
    filename: string;
    contentType: string;
    bytes: Uint8Array;
  }>;
}): { body: ReadableStream<Uint8Array>; contentTypeHeader: string } {
  const boundary = `imp-bound-${Math.random().toString(16).slice(2)}`;
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];

  for (const [key, value] of Object.entries(options.fields ?? {})) {
    chunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`
      )
    );
  }

  if (options.includeCsv !== false) {
    const filename = options.csvFilename ?? 'import.csv';
    const contentType = options.csvContentType ?? 'text/csv';
    const bytes = options.csvBytes ?? new Uint8Array(0);
    chunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`
      )
    );
    chunks.push(bytes);
    chunks.push(enc.encode('\r\n'));
  }

  for (const media of options.mediaParts ?? []) {
    chunks.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${media.fieldName ?? 'media'}"; filename="${media.filename}"\r\nContent-Type: ${media.contentType}\r\n\r\n`
      )
    );
    chunks.push(media.bytes);
    chunks.push(enc.encode('\r\n'));
  }

  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const combined = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    combined.set(c, pos);
    pos += c.byteLength;
  }

  return {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(combined);
        controller.close();
      },
    }),
    contentTypeHeader: `multipart/form-data; boundary=${boundary}`,
  };
}

function createRealD1Db(
  boundParamsOut?: number[],
  hooks?: {
    onBeforeBatch?: () => Promise<void> | void;
    onAfterBatch?: () => Promise<void> | void;
    recordedStatementsOut?: Array<{ sql: string; params: unknown[] }>;
  }
): {
  db: ReturnType<typeof drizzleD1>;
  sqlite: Sqlite.Database;
} {
  const d1Sqlite = new Sqlite(':memory:');
  d1Sqlite.pragma('foreign_keys = ON');
  migrate(drizzle(d1Sqlite), { migrationsFolder: './src/db/migrations' });
  const client = {
    prepare(query: string) {
      let params: unknown[] = [];
      const stmt = {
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
            .all(...params),
        first: async () => d1Sqlite.prepare(query).get(...params) ?? null,
        run: async () => {
          const info = d1Sqlite.prepare(query).run(...params);
          return { success: true, meta: { changes: info.changes } };
        },
        _exec() {
          boundParamsOut?.push(params.length);
          hooks?.recordedStatementsOut?.push({
            sql: query,
            params: [...params],
          });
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
    async batch(stmts: Array<{ _exec: () => unknown }>) {
      await hooks?.onBeforeBatch?.();
      const results = d1Sqlite.transaction(() => stmts.map((s) => s._exec()))();
      await hooks?.onAfterBatch?.();
      return results;
    },
  };
  return { db: drizzleD1(client as unknown as D1Database), sqlite: d1Sqlite };
}

let app: ReturnType<typeof createHonoApp>;
let cleanup: MediaCleanupCoordinator;
let memStore: Map<
  string,
  { bytes: Uint8Array; contentType?: string; uploaded: Date }
>;
const ids: Record<string, number> = {};
const cookies: Record<string, string> = {};
let existingOwnPlaceId = 0;
let existingForeignPlaceId = 0;
let existingOwnSpeakerId = 0;
let existingForeignSpeakerId = 0;
let existingOwnStoryId = 0;
let existingOwnFileId = '';
let existingForeignFileId = '';

async function insertRow(table: any, values: any): Promise<number> {
  const [inserted] = await db
    .insert(table)
    .values(values)
    .returning({ id: table.id });
  return inserted.id as number;
}

async function loginAs(email: string, communityId?: number): Promise<string> {
  let communitySlug: string | undefined;
  if (communityId !== undefined) {
    const [row] = await db
      .select({ slug: tables.communities.slug })
      .from(tables.communities)
      .where(eq(tables.communities.id, communityId))
      .limit(1);
    communitySlug = row?.slug;
  }
  const res = await app.request(`${API_ORIGIN}/v2/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identifier: email,
      derivedKey: TEST_DERIVED_KEY,
      ...(communitySlug === undefined ? {} : { communitySlug }),
    }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function postPreview(
  targetApp: ReturnType<typeof createHonoApp>,
  opts: {
    cookie?: string;
    origin?: string;
    csvFilename?: string;
    csvContentType?: string;
    csvText?: string;
    csvBytes?: Uint8Array;
    includeCsv?: boolean;
    fields?: Record<string, string>;
    mediaParts?: Array<{
      fieldName?: string;
      filename: string;
      contentType: string;
      bytes: Uint8Array;
    }>;
  }
) {
  const csvBytes =
    opts.csvBytes ??
    (opts.csvText !== undefined
      ? new TextEncoder().encode(opts.csvText)
      : undefined);
  const mp = buildImportMultipart({
    csvFilename: opts.csvFilename,
    csvContentType: opts.csvContentType,
    csvBytes,
    includeCsv: opts.includeCsv,
    fields: opts.fields,
    mediaParts: opts.mediaParts,
  });
  const headers: Record<string, string> = {
    'content-type': mp.contentTypeHeader,
    origin: opts.origin ?? CLIENT_ORIGIN,
  };
  if (opts.cookie) headers.cookie = opts.cookie;
  return targetApp.request(`${API_ORIGIN}/v2/imports/preview`, {
    method: 'POST',
    headers,
    body: mp.body,
    duplex: 'half',
  } as RequestInit);
}

describe('Slice 12 POST /v2/imports/preview (#123, #197)', () => {
  beforeAll(async () => {
    migrate(db, { migrationsFolder: './src/db/migrations' });
    const now = new Date('2026-06-01T12:00:00.000Z');
    const seed = await argon2Seed(TEST_DERIVED_KEY);

    ids.ownCommunity = await insertRow(tables.communities, {
      name: 'Import Own Community',
      slug: 'import-own-comm',
      publicStories: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    ids.foreignCommunity = await insertRow(tables.communities, {
      name: 'Import Foreign Community',
      slug: 'import-foreign-comm',
      publicStories: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    ids.disabledCommunity = await insertRow(tables.communities, {
      name: 'Import Disabled Community',
      slug: 'import-disabled-comm',
      publicStories: false,
      isActive: false,
      createdAt: now,
      updatedAt: now,
    });

    const addUser = async (
      email: string,
      role: string,
      communityId: number | null
    ) =>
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

    await addUser('imp-viewer@example.test', 'viewer', ids.ownCommunity);
    await addUser('imp-member@example.test', 'member', ids.ownCommunity);
    await addUser('imp-editor@example.test', 'editor', ids.ownCommunity);
    await addUser('imp-admin@example.test', 'admin', ids.ownCommunity);
    await addUser('imp-foreign@example.test', 'editor', ids.foreignCommunity);
    await addUser('imp-super@example.test', 'super_admin', null);
    await addUser('imp-dis-admin@example.test', 'admin', ids.disabledCommunity);

    existingOwnPlaceId = await insertRow(tables.places, {
      name: 'Existing Creek',
      communityId: ids.ownCommunity,
      latitude: 1.5,
      longitude: 2.5,
      isRestricted: false,
      createdAt: now,
      updatedAt: now,
    });
    existingForeignPlaceId = await insertRow(tables.places, {
      name: 'Foreign Peak',
      communityId: ids.foreignCommunity,
      latitude: 3.5,
      longitude: 4.5,
      isRestricted: false,
      createdAt: now,
      updatedAt: now,
    });
    existingOwnSpeakerId = await insertRow(tables.speakers, {
      name: 'Existing Elder',
      communityId: ids.ownCommunity,
      createdAt: now,
      updatedAt: now,
    });
    existingForeignSpeakerId = await insertRow(tables.speakers, {
      name: 'Foreign Speaker',
      communityId: ids.foreignCommunity,
      createdAt: now,
      updatedAt: now,
    });
    existingOwnStoryId = await insertRow(tables.stories, {
      title: 'Existing Song',
      slug: 'existing-song',
      communityId: ids.ownCommunity,
      privacyLevel: 'public',
      isRestricted: false,
      createdAt: now,
      updatedAt: now,
    });
    expect(existingOwnStoryId).toBeGreaterThan(0);

    const mem = createListableMemoryStorage();
    memStore = mem.store;
    const appNow = new Date('2026-06-15T12:00:00.000Z');
    cleanup = new MediaCleanupCoordinator(db, mem.storage, {
      now: () => appNow,
    });
    app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      storage: mem.storage,
      mediaCleanup: cleanup,
      publicOrigin: API_ORIGIN,
      corsOrigins: [CLIENT_ORIGIN],
      secureCookies: false,
      serverSecret: makeServerSecret(),
      now: () => appNow,
    });

    cookies.viewer = await loginAs('imp-viewer@example.test', ids.ownCommunity);
    cookies.member = await loginAs('imp-member@example.test', ids.ownCommunity);
    cookies.editor = await loginAs('imp-editor@example.test', ids.ownCommunity);
    cookies.admin = await loginAs('imp-admin@example.test', ids.ownCommunity);
    cookies.foreign = await loginAs(
      'imp-foreign@example.test',
      ids.foreignCommunity
    );
    cookies.superAdmin = await loginAs('imp-super@example.test');
    cookies.disabledAdmin = await loginAs(
      'imp-dis-admin@example.test',
      ids.disabledCommunity
    );

    // Upload one authorized existing own-community media file and one foreign file.
    const upOwnMultipart = rawUploadRequest({
      filename: 'existing-own.png',
      contentType: 'image/png',
      bytes: PNG_BYTES,
    });
    const upOwn = await app.request(
      `${API_ORIGIN}/v2/media${upOwnMultipart.search}`,
      {
        method: 'POST',
        headers: {
          ...upOwnMultipart.headers,
          cookie: cookies.editor,
          origin: CLIENT_ORIGIN,
        },
        body: upOwnMultipart.body,
      }
    );
    expect(upOwn.status).toBe(201);
    existingOwnFileId = MediaUploadResponseSchema.parse(await upOwn.json()).data
      .id;

    // Seed foreign file row via direct DB insert + memory store for cross-community test.
    existingForeignFileId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
    const foreignKey = `communities/${ids.foreignCommunity}/media/${existingForeignFileId}`;
    memStore.set(foreignKey, {
      bytes: PNG_BYTES,
      contentType: 'image/png',
      uploaded: now,
    });
    await db.insert(tables.files).values({
      id: existingForeignFileId,
      filename: existingForeignFileId,
      originalName: 'foreign.png',
      path: foreignKey,
      storageKey: foreignKey,
      url: `/v2/media/${existingForeignFileId}`,
      mimeType: 'image/png',
      size: PNG_BYTES.byteLength,
      byteSize: PNG_BYTES.byteLength,
      checksum: createHash('sha256').update(PNG_BYTES).digest('hex'),
      communityId: ids.foreignCommunity,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
  });

  beforeEach(async () => {
    await db
      .update(tables.importManifests)
      .set({ status: 'discarded' })
      .where(eq(tables.importManifests.status, 'previewed'));
  });

  afterAll(() => {
    sqlite.close();
  });

  it('enforces authentication, roles, disabled community, CSRF origin, and media Content-Type/size gates', async () => {
    const unauth = await postPreview(app, {
      csvText: 'name\nAlpha\n',
      fields: { kind: 'places' },
    });
    expect(unauth.status).toBe(401);

    for (const c of [
      cookies.viewer,
      cookies.member,
      cookies.superAdmin,
      cookies.disabledAdmin,
    ]) {
      const res = await postPreview(app, {
        cookie: c,
        csvText: 'name\nAlpha\n',
        fields: { kind: 'places' },
      });
      expect(res.status).toBe(403);
    }

    const csrfRes = await postPreview(app, {
      cookie: cookies.editor,
      origin: FOREIGN_ORIGIN,
      csvText: 'name\nAlpha\n',
      fields: { kind: 'places' },
    });
    expect(csrfRes.status).toBe(403);

    const nonMultipart = await app.request(`${API_ORIGIN}/v2/imports/preview`, {
      method: 'POST',
      headers: {
        cookie: cookies.editor,
        origin: CLIENT_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'places' }),
    });
    expect(nonMultipart.status).toBe(415);

    const tooLargeHeader = await app.request(
      `${API_ORIGIN}/v2/imports/preview`,
      {
        method: 'POST',
        headers: {
          cookie: cookies.editor,
          origin: CLIENT_ORIGIN,
          'content-type': 'multipart/form-data; boundary=abc',
          'content-length': String(200 * 1024 * 1024),
        },
        body: '',
      }
    );
    expect(tooLargeHeader.status).toBe(413);

    const oversizeCsv = await postPreview(app, {
      cookie: cookies.editor,
      csvBytes: new Uint8Array(MAX_IMPORT_CSV_BYTES + 1),
      fields: { kind: 'places' },
    });
    expect(oversizeCsv.status).toBe(413);
  });

  it('previews places CSV with UTF-8 BOM, negative coordinates, HTML sanitisation, staged media + SHA-256, and strict pre-commit staging isolation', async () => {
    const csvText =
      '\uFEFFname,description,type_of_place,region,latitude,longitude,photo,name_audio\r\n' +
      `"Cedar Point","<p>Lookout <a href=""https://example.org"">link</a></p>",ridge,North,-3.119,-60.021,"cedar.png|${existingOwnFileId}",cedar.wav\r\n`;

    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: '../nested/places.csv',
      csvText,
      fields: { kind: 'places' },
      mediaParts: [
        {
          filename: 'cedar.png',
          contentType: 'image/png',
          bytes: PNG_BYTES,
        },
        {
          filename: 'cedar.wav',
          contentType: 'audio/wav',
          bytes: WAV_BYTES,
        },
      ],
    });
    expect(res.status).toBe(201);
    const parsed = ImportManifestDetailResponseSchema.parse(await res.json());
    const data = parsed.data;
    expect(data.kind).toBe('places');
    expect(data.status).toBe('previewed');
    expect(data.sourceFileName).toBe('places.csv');
    expect(data.rowCount).toBe(1);
    expect(data.validRowCount).toBe(1);
    expect(data.errorCount).toBe(0);
    expect(data.stagedMediaCount).toBe(2);
    expect(data.mediaSummary).toEqual({
      stagedCount: 2,
      existingReferencedCount: 1,
      totalAttachmentRefs: 3,
    });
    expect(data.canCommit).toBe(true);
    expect(data.commitPlan.withinD1Budget).toBe(true);
    expect(data.audienceMapping).toBeNull();
    expect(data.relatedRecords).toEqual({
      resolvedPlacesCount: 0,
      placesToCreateCount: 0,
      resolvedSpeakersCount: 0,
      speakersToCreateCount: 0,
    });
    expect(data.previewRowsTruncated).toBe(false);
    expect(data.previewRows).toEqual([
      {
        kind: 'places',
        rowNumber: 1,
        name: 'Cedar Point',
        descriptionExcerpt: 'Lookout link',
        typeOfPlace: 'ridge',
        region: 'North',
        latitude: -3.119,
        longitude: -60.021,
        attachments: [
          { role: 'place_photo', ordinal: 0, source: 'staged' },
          { role: 'place_photo', ordinal: 1, source: 'existing' },
          { role: 'place_name_audio', ordinal: 0, source: 'staged' },
        ],
      },
    ]);

    // No internal storage keys, checksums, sourceFileId, or attachment fileId UUIDs leaked.
    const serializedText = JSON.stringify(data);
    expect(serializedText).not.toContain('storageKey');
    expect(serializedText).not.toContain('checksum');
    expect(serializedText).not.toContain('sourceFileId');
    expect(serializedText).not.toContain(existingOwnFileId);
    expect(serializedText).not.toContain('<a href=');

    const [manifestRow] = await db
      .select()
      .from(tables.importManifests)
      .where(eq(tables.importManifests.id, data.id));
    expect(manifestRow).toBeDefined();
    expect(manifestRow!.stagedFileIds).toHaveLength(2);
    expect(serializedText).not.toContain(manifestRow!.sourceFileId);
    for (const stagedId of manifestRow!.stagedFileIds) {
      expect(serializedText).not.toContain(stagedId);
    }

    // Verify SHA-256 checksums & is_active = false on source CSV and staged media.
    const [sourceFileRow] = await db
      .select()
      .from(tables.files)
      .where(eq(tables.files.id, manifestRow!.sourceFileId));
    expect(sourceFileRow?.isActive).toBe(false);
    expect(serializedText).not.toContain(sourceFileRow!.storageKey!);
    expect(serializedText).not.toContain(sourceFileRow!.checksum!);
    expect(sourceFileRow?.checksum).toBe(
      createHash('sha256')
        .update(new TextEncoder().encode(csvText))
        .digest('hex')
    );

    const expectedPngHash = createHash('sha256')
      .update(PNG_BYTES)
      .digest('hex');
    for (const stagedId of manifestRow!.stagedFileIds) {
      const [f] = await db
        .select()
        .from(tables.files)
        .where(eq(tables.files.id, stagedId));
      expect(f?.isActive).toBe(false);
      expect(f?.checksum).toBeTruthy();
      if (f?.mimeType === 'image/png') {
        expect(f.checksum).toBe(expectedPngHash);
      }

      // Staged files MUST stay unreachable on every media/attachment surface pre-commit.
      const mediaGet = await app.request(`${API_ORIGIN}/v2/media/${stagedId}`, {
        headers: { cookie: cookies.admin },
      });
      expect(mediaGet.status).toBe(404);

      const metaGet = await app.request(
        `${API_ORIGIN}/v2/media/${stagedId}/metadata`,
        { headers: { cookie: cookies.admin } }
      );
      expect(metaGet.status).toBe(404);

      const delMedia = await app.request(`${API_ORIGIN}/v2/media/${stagedId}`, {
        method: 'DELETE',
        headers: { cookie: cookies.admin, origin: CLIENT_ORIGIN },
      });
      expect(delMedia.status).toBe(404);
    }

    // Source CSV must also be unreachable via /v2/media/:id and cannot be deleted.
    const srcGet = await app.request(
      `${API_ORIGIN}/v2/media/${manifestRow!.sourceFileId}`,
      { headers: { cookie: cookies.admin } }
    );
    expect(srcGet.status).toBe(404);

    // Orphan & unreferenced sweeps must NOT remove staged files or source CSV!
    const manifestFileIds = [
      manifestRow!.sourceFileId,
      ...manifestRow!.stagedFileIds,
    ];
    const sweepDbRes = await cleanup.sweepUnreferencedFiles({
      fileIds: manifestFileIds,
      olderThan: new Date('2030-01-01T00:00:00.000Z'),
    });
    expect(sweepDbRes.deletedCount).toBe(0);
    const sweepObjRes = await cleanup.sweepOrphanObjects({
      olderThan: new Date('2030-01-01T00:00:00.000Z'),
    });
    expect(sweepObjRes.deletedCount).toBe(0);
    expect(memStore.has(sourceFileRow!.storageKey!)).toBe(true);
    for (const stagedId of manifestRow!.stagedFileIds) {
      const [rowAfterSweep] = await db
        .select({ storageKey: tables.files.storageKey })
        .from(tables.files)
        .where(eq(tables.files.id, stagedId));
      expect(rowAfterSweep?.storageKey).toBeTruthy();
      expect(memStore.has(rowAfterSweep!.storageKey!)).toBe(true);
    }

    // Content-free import.preview audit entry was written atomically.
    const audits = await db
      .select()
      .from(tables.auditEntries)
      .where(
        and(
          eq(tables.auditEntries.communityId, ids.ownCommunity),
          eq(tables.auditEntries.action, 'import.preview')
        )
      );
    expect(
      audits.some((a) =>
        JSON.stringify(a.resourceIds).includes(String(data.id))
      )
    ).toBe(true);
    const matchingAudit = audits.find((a) =>
      JSON.stringify(a.resourceIds).includes(String(data.id))
    )!;
    expect(matchingAudit.resourceType).toBe('import_manifest');
    expect(matchingAudit.ipAddress).toBeNull();
    expect(matchingAudit.userAgent).toBeNull();
    expect(() =>
      validateContentFreeAuditEntry({
        communityId: matchingAudit.communityId,
        actorId: matchingAudit.actorId,
        action: matchingAudit.action,
        resourceType: matchingAudit.resourceType,
        resourceIds: matchingAudit.resourceIds,
        outcome: matchingAudit.outcome,
        ipAddress: matchingAudit.ipAddress,
        userAgent: matchingAudit.userAgent,
      })
    ).not.toThrow();
  });

  it('previews stories with explicit header/audience mappings, related records, and records unknown audience without coercing to public', async () => {
    const csvText =
      'Story Name,Audience,Summary,Location Name,Narrator Name,Places,Speakers,Links,Attachment\n' +
      `"River Tale","anon","<p>Oral history</p>","New Landing","New Narrator","${existingOwnPlaceId}","${existingOwnSpeakerId}","https://example.org/watch","tale.png"\n` +
      '"Restricted Tale","elders_only","<p>Unknown</p>","","","","","",""\n' +
      '"Blank Audience Tale","","<p>Blank</p>","","","","","",""\n';

    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText,
      fields: {
        kind: 'stories',
        mappings: JSON.stringify({
          title: 'Story Name',
          visibility: 'Audience',
          description: 'Summary',
          interviewLocationName: 'Location Name',
          interviewerName: 'Narrator Name',
          placeIds: 'Places',
          speakerIds: 'Speakers',
          externalMediaLinks: 'Links',
          media: 'Attachment',
        }),
        audienceMapping: JSON.stringify({ anon: 'public' }),
      },
      mediaParts: [
        { filename: 'tale.png', contentType: 'image/png', bytes: PNG_BYTES },
      ],
    });
    expect(res.status).toBe(201);
    const parsed = ImportManifestDetailResponseSchema.parse(await res.json());
    const data = parsed.data;
    expect(data.rowCount).toBe(3);
    expect(data.validRowCount).toBe(1);
    expect(data.errorCount).toBe(2);
    expect(data.canCommit).toBe(false);
    expect(data.audienceMapping).toEqual({ anon: 'public' });
    expect(data.audienceSummary).toEqual({
      public: 1,
      community: 0,
      editors: 0,
    });
    expect(data.relatedRecords).toEqual({
      resolvedPlacesCount: 1,
      placesToCreateCount: 1,
      resolvedSpeakersCount: 1,
      speakersToCreateCount: 1,
    });
    expect(data.previewRowsTruncated).toBe(false);
    expect(data.previewRows).toEqual([
      {
        kind: 'stories',
        rowNumber: 1,
        title: 'River Tale',
        visibility: 'public',
        descriptionExcerpt: 'Oral history',
        topic: null,
        language: 'en',
        dateInterviewed: null,
        interviewLocation: { resolution: 'create', name: 'New Landing' },
        interviewer: { resolution: 'create', name: 'New Narrator' },
        places: [{ resolution: 'existing', id: existingOwnPlaceId }],
        speakers: [{ resolution: 'existing', id: existingOwnSpeakerId }],
        attachments: [{ role: 'story_media', ordinal: 0, source: 'staged' }],
        externalMediaLinks: ['https://example.org/watch'],
      },
    ]);
    // Rejected rows & unknown audience values never appear in previewRows or rowErrors.
    expect(JSON.stringify(data.previewRows)).not.toContain('Restricted Tale');
    expect(JSON.stringify(data.previewRows)).not.toContain(
      'Blank Audience Tale'
    );
    expect(data.rowErrors).toEqual([
      {
        row: 2,
        field: 'visibility',
        code: 'unknown_audience',
        message: expect.any(String),
      },
      {
        row: 3,
        field: 'visibility',
        code: 'missing_required',
        message: expect.any(String),
      },
    ]);
    // Never echo raw unknown audience text!
    expect(JSON.stringify(data.rowErrors)).not.toContain('elders_only');
  });

  it('rejects missing media, media category mismatch, cross-community refs, formula injection, bad HTML href, and cleans up unused staged media', async () => {
    const csvText =
      'title,visibility,description,placeIds,speakerIds,media,externalMediaLinks\n' +
      `"=SUM(1,2)",public,"<p>ok</p>",${existingOwnPlaceId},${existingOwnSpeakerId},,""\n` +
      `"Bad Href",community,"<p><a href=""javascript:alert(1)"">x</a></p>",${existingOwnPlaceId},${existingOwnSpeakerId},,""\n` +
      `"Cross Place",editors,"<p>ok</p>",${existingForeignPlaceId},${existingOwnSpeakerId},,""\n` +
      `"Cross Speaker",editors,"<p>ok</p>",${existingOwnPlaceId},${existingForeignSpeakerId},,""\n` +
      `"Cross File",editors,"<p>ok</p>",${existingOwnPlaceId},${existingOwnSpeakerId},${existingForeignFileId},""\n` +
      `"Missing Media",editors,"<p>ok</p>",${existingOwnPlaceId},${existingOwnSpeakerId},missing.png,""\n` +
      `"Bad External",editors,"<p>ok</p>",${existingOwnPlaceId},${existingOwnSpeakerId},,"javascript:alert(1)"\n` +
      `"Unused Staged On Bad Row",unknown_aud,"<p>ok</p>",${existingOwnPlaceId},${existingOwnSpeakerId},unused-bad-row.png,""\n`;

    const keysBefore = new Set(memStore.keys());
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvText,
      fields: { kind: 'stories' },
      mediaParts: [
        {
          filename: 'unused-bad-row.png',
          contentType: 'image/png',
          bytes: PNG_BYTES,
        },
      ],
    });
    expect(res.status).toBe(201);
    const parsed = ImportManifestDetailResponseSchema.parse(await res.json());
    expect(parsed.data.validRowCount).toBe(0);
    expect(parsed.data.canCommit).toBe(false);
    expect(parsed.data.stagedMediaCount).toBe(0);
    expect(parsed.data.rowErrors.map((e) => e.code)).toEqual(
      expect.arrayContaining([
        'formula_injection',
        'invalid_description',
        'missing_place',
        'missing_speaker',
        'missing_media',
        'invalid_url',
        'unknown_audience',
      ])
    );

    // Media uploaded for failed row was immediately cleaned from storage, leaving only source CSV.
    const newKeys = [...memStore.keys()].filter((k) => !keysBefore.has(k));
    expect(newKeys).toHaveLength(1);
    expect(newKeys[0]).toContain('/imports/');
  });

  it('rejects media category mismatch on places/speakers and supports duplicateStrategy error vs skip', async () => {
    const placeRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText:
        'name,photo,name_audio\nExisting Creek,song.wav,pic.png\nNew Hill,pic.png,song.wav\n',
      fields: { kind: 'places', duplicateStrategy: 'skip' },
      mediaParts: [
        { filename: 'pic.png', contentType: 'image/png', bytes: PNG_BYTES },
        { filename: 'song.wav', contentType: 'audio/wav', bytes: WAV_BYTES },
      ],
    });
    expect(placeRes.status).toBe(201);
    const placeParsed = ImportManifestDetailResponseSchema.parse(
      await placeRes.json()
    );
    expect(placeParsed.data.skippedDuplicateCount).toBe(1);
    expect(placeParsed.data.validRowCount).toBe(1);
    expect(placeParsed.data.canCommit).toBe(true);

    const mismatchRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,birth_date,photo\nSpeaker One,2026-02-30,song.wav\n',
      fields: { kind: 'speakers' },
      mediaParts: [
        { filename: 'song.wav', contentType: 'audio/wav', bytes: WAV_BYTES },
      ],
    });
    expect(mismatchRes.status).toBe(201);
    const mismatchParsed = ImportManifestDetailResponseSchema.parse(
      await mismatchRes.json()
    );
    expect(mismatchParsed.data.rowErrors.map((e) => e.code)).toEqual([
      'invalid_date',
      'media_type_mismatch',
    ]);
  });

  it('rejects malformed CSV, bad media bytes, disallowed mappings (communityId/elderStatus), and cleans up storage on error', async () => {
    const keysBefore = new Set(memStore.keys());

    // Spoofed media bytes (PNG bytes declared as audio/mpeg .mp3)
    const spoofRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,photo\nHill,spoof.mp3\n',
      fields: { kind: 'places' },
      mediaParts: [
        {
          filename: 'spoof.mp3',
          contentType: 'audio/mpeg',
          bytes: PNG_BYTES,
        },
      ],
    });
    expect(spoofRes.status).toBe(400);

    // Invalid UTF-8 bytes
    const invalidUtf8 = await postPreview(app, {
      cookie: cookies.editor,
      csvBytes: Uint8Array.from([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0xff]),
      fields: { kind: 'places' },
    });
    expect(invalidUtf8.status).toBe(400);

    // Disallowed mappings (tenant override / removed V1 elderStatus)
    const disallowedMap = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,c\nHill,1\n',
      fields: {
        kind: 'places',
        mappings: JSON.stringify({ name: 'name', communityId: 'c' }),
      },
    });
    expect(disallowedMap.status).toBe(400);

    const elderMap = await postPreview(app, {
      cookie: cookies.editor,
      csvText: 'name,e\nSpeaker,true\n',
      fields: {
        kind: 'speakers',
        mappings: JSON.stringify({ name: 'name', elderStatus: 'e' }),
      },
    });
    expect(elderMap.status).toBe(400);

    // Non-.csv extension
    const nonCsv = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: 'places.txt',
      csvText: 'name\nHill\n',
      fields: { kind: 'places' },
    });
    expect(nonCsv.status).toBe(400);

    // Verify no leaked storage objects left behind from any of those failures.
    expect([...memStore.keys()]).toEqual([...keysBefore]);
  });

  it('enforces D1 commit-plan budget (422) and 1-import-per-UTC-day limit (429) on D1, rolling back storage', async () => {
    const boundCounts: number[] = [];
    const d1 = createRealD1Db(boundCounts);
    try {
      const now = new Date('2026-06-15T12:00:00.000Z');
      const d1Tables = tablesFor(d1.db);
      const seed = await argon2Seed(TEST_DERIVED_KEY);
      const [comm] = await d1.db
        .insert(d1Tables.communities)
        .values({
          name: 'D1 Import Comm',
          slug: 'd1-import-comm',
          publicStories: false,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: d1Tables.communities.id });
      const [editor] = await d1.db
        .insert(d1Tables.users)
        .values({
          email: 'd1-editor@example.test',
          username: 'd1_editor',
          ...deriveUserIdentityColumns({
            email: 'd1-editor@example.test',
            username: 'd1_editor',
          }),
          firstName: 'D1',
          lastName: 'Editor',
          ...seed,
          role: 'editor',
          communityId: comm.id,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: d1Tables.users.id });

      const d1Mem = createListableMemoryStorage();
      const d1Cleanup = new MediaCleanupCoordinator(d1.db, d1Mem.storage, {
        now: () => now,
      });
      const d1App = createHonoApp({
        repository: new HonoFoundationRepository(d1.db as any),
        storage: d1Mem.storage,
        mediaCleanup: d1Cleanup,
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
          identifier: 'd1-editor@example.test',
          communitySlug: 'd1-import-comm',
          derivedKey: TEST_DERIVED_KEY,
        }),
      });
      expect(loginRes.status).toBe(200);
      const d1Cookie = (loginRes.headers.get('set-cookie') ?? '').split(
        ';'
      )[0]!;

      // 1. Over-statement budget (> 1,000 statements) -> 422 + rollback storage
      const manyStoriesCsv =
        'title,visibility\n' +
        Array.from(
          { length: 1_005 },
          (_, i) => `D1 Story ${i + 1},public`
        ).join('\n') +
        '\n';
      const overRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvText: manyStoriesCsv,
        fields: { kind: 'stories' },
        mediaParts: [
          { filename: 'tmp.png', contentType: 'image/png', bytes: PNG_BYTES },
        ],
      });
      expect(overRes.status).toBe(422);
      const overBody = (await overRes.json()) as {
        code: string;
        error: string;
        details: { alternatives: string };
      };
      expect(overBody.code).toBe('d1_budget_exceeded');
      expect(overBody.error).toContain('1000');
      expect(overBody.details.alternatives).toContain('field kit');
      expect(d1Mem.store.size).toBe(0);

      // 2. Valid preview on real D1 driver succeeds + stays <= 100 bound params/stmt
      boundCounts.length = 0;
      const okRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvText: 'name,region\nD1 Valley,West\n',
        fields: { kind: 'places' },
        mediaParts: [],
      });
      expect(okRes.status).toBe(201);
      expect(Math.max(...boundCounts)).toBeLessThanOrEqual(100);

      // 3. Committed import today triggers 429 on D1; committed yesterday does not.
      const okJson = ImportManifestDetailResponseSchema.parse(
        await okRes.json()
      );
      await d1.db
        .update(d1Tables.importManifests)
        .set({
          status: 'committed',
          committedAt: now.getTime() - 60_000,
        })
        .where(eq(d1Tables.importManifests.id, okJson.data.id));

      const dailyRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvText: 'name,region\nD1 Valley Two,East\n',
        fields: { kind: 'places' },
      });
      expect(dailyRes.status).toBe(429);
      const dailyBody = (await dailyRes.json()) as {
        code: string;
        error: string;
      };
      expect(dailyBody.code).toBe('d1_daily_import_limit');
      expect(dailyBody.error).toContain('field kit');

      // Move committedAt to yesterday UTC -> allowed again.
      await d1.db
        .update(d1Tables.importManifests)
        .set({
          committedAt: Date.UTC(2026, 5, 14, 23, 59, 0),
        })
        .where(eq(d1Tables.importManifests.id, okJson.data.id));

      const nextDayRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvText: 'name,region\nD1 Valley Next Day,South\n',
        fields: { kind: 'places' },
      });
      expect(nextDayRes.status).toBe(201);
      expect(editor.id).toBeGreaterThan(0);
    } finally {
      d1.sqlite.close();
    }
  });

  it('rejects CSV exceeding MAX_CSV_ROWS or MAX_CSV_CELL_LENGTH with 400 and content-free errors', async () => {
    const secretRowMarker = 'SECRET_OVER_CAP_ROW_VALUE';
    const overRowsCsv =
      'name\n' +
      Array.from(
        { length: MAX_CSV_ROWS + 1 },
        (_, i) => `${secretRowMarker}_${i}`
      ).join('\n') +
      '\n';
    const overRowsRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: overRowsCsv,
      fields: { kind: 'places' },
    });
    expect(overRowsRes.status).toBe(400);
    const overRowsText = await overRowsRes.text();
    expect(overRowsText).not.toContain(secretRowMarker);

    const secretCellMarker = 'SECRET_OVER_CELL_VALUE_';
    const oversizedCell =
      secretCellMarker +
      'x'.repeat(MAX_CSV_CELL_LENGTH + 1 - secretCellMarker.length);
    const overCellRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `name\n${oversizedCell}\n`,
      fields: { kind: 'places' },
    });
    expect(overCellRes.status).toBe(400);
    const overCellText = await overCellRes.text();
    expect(overCellText).not.toContain(secretCellMarker);
  });

  it('caps previewRows to MAX_IMPORT_PREVIEW_SAMPLE_ROWS, truncates long description excerpts, deduplicates related counts, and keeps stories audienceMapping', async () => {
    const longPlain = 'Long story note '.repeat(40);
    const placesCsv =
      'name,description\n' +
      Array.from(
        { length: MAX_IMPORT_PREVIEW_SAMPLE_ROWS + 5 },
        (_, i) =>
          `Sample Place ${i + 1},"<p>${i === 0 ? longPlain : `Short ${i + 1}`}</p>"`
      ).join('\n') +
      '\n';
    const cappedRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: placesCsv,
      fields: { kind: 'places' },
    });
    expect(cappedRes.status).toBe(201);
    const capped = ImportManifestDetailResponseSchema.parse(
      await cappedRes.json()
    ).data;
    expect(capped.validRowCount).toBe(MAX_IMPORT_PREVIEW_SAMPLE_ROWS + 5);
    expect(capped.previewRows).toHaveLength(MAX_IMPORT_PREVIEW_SAMPLE_ROWS);
    expect(capped.previewRowsTruncated).toBe(true);
    expect(capped.audienceMapping).toBeNull();
    const firstPlace = capped.previewRows[0]!;
    expect(firstPlace.kind).toBe('places');
    if (firstPlace.kind === 'places') {
      expect(firstPlace.descriptionExcerpt?.endsWith('…')).toBe(true);
      expect(firstPlace.descriptionExcerpt?.length).toBeLessThanOrEqual(
        MAX_IMPORT_PREVIEW_DESCRIPTION_CHARS + 1
      );
    }

    const speakersRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText:
        'name,birthplace_id,birthplace_name\n' +
        `Speaker Existing A,${existingOwnPlaceId},\n` +
        `Speaker Existing B,${existingOwnPlaceId},\n` +
        'Speaker New C,,Fresh Valley\n',
      fields: { kind: 'speakers' },
    });
    expect(speakersRes.status).toBe(201);
    const speakersDetail = ImportManifestDetailResponseSchema.parse(
      await speakersRes.json()
    ).data;
    expect(speakersDetail.audienceMapping).toBeNull();
    expect(speakersDetail.relatedRecords).toEqual({
      resolvedPlacesCount: 1,
      placesToCreateCount: 1,
      resolvedSpeakersCount: 0,
      speakersToCreateCount: 0,
    });
    expect(speakersDetail.previewRows).toEqual([
      {
        kind: 'speakers',
        rowNumber: 1,
        name: 'Speaker Existing A',
        birthDate: null,
        birthplace: { resolution: 'existing', id: existingOwnPlaceId },
        affiliation: null,
        attachments: [],
      },
      {
        kind: 'speakers',
        rowNumber: 2,
        name: 'Speaker Existing B',
        birthDate: null,
        birthplace: { resolution: 'existing', id: existingOwnPlaceId },
        affiliation: null,
        attachments: [],
      },
      {
        kind: 'speakers',
        rowNumber: 3,
        name: 'Speaker New C',
        birthDate: null,
        birthplace: { resolution: 'create', name: 'Fresh Valley' },
        affiliation: null,
        attachments: [],
      },
    ]);

    const storyDefaultMapRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: `title,visibility,place_ids,speaker_ids,media\nDefault Aud Story,community,"${existingOwnPlaceId}|${existingOwnPlaceId}",${existingOwnSpeakerId},${existingOwnFileId}\n`,
      fields: { kind: 'stories' },
    });
    expect(storyDefaultMapRes.status).toBe(201);
    const storyDetail = ImportManifestDetailResponseSchema.parse(
      await storyDefaultMapRes.json()
    ).data;
    expect(storyDetail.audienceMapping).toEqual({});
    expect(storyDetail.relatedRecords).toEqual({
      resolvedPlacesCount: 1,
      placesToCreateCount: 0,
      resolvedSpeakersCount: 1,
      speakersToCreateCount: 0,
    });
    const storyWire = JSON.stringify(storyDetail);
    expect(storyWire).not.toContain('storageKey');
    expect(storyWire).not.toContain('checksum');
    expect(storyWire).not.toContain('sourceFileId');
    expect(storyWire).not.toContain(existingOwnFileId);
  });

  it('rejects formula prefixes after leading LF/CRLF/whitespace in quoted multiline cells on places and stories previews', async () => {
    const placesFormulaCsv =
      'name,description\n' +
      '"Multiline LF","' +
      '\n=1+1' +
      '"\n' +
      '"Multiline CRLF","' +
      "\r\n+cmd|'/c calc'!A0" +
      '"\n' +
      '"Multiline Mixed","' +
      ' \n\t@SUM(1,2)' +
      '"\n';
    const badPlacesRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: placesFormulaCsv,
      fields: { kind: 'places' },
    });
    expect(badPlacesRes.status).toBe(201);
    const badPlaces = ImportManifestDetailResponseSchema.parse(
      await badPlacesRes.json()
    ).data;
    expect(badPlaces.canCommit).toBe(false);
    expect(badPlaces.validRowCount).toBe(0);
    expect(badPlaces.rowErrors).toHaveLength(3);
    expect(
      badPlaces.rowErrors.every(
        (e) => e.field === 'description' && e.code === 'formula_injection'
      )
    ).toBe(true);

    const storiesFormulaCsv =
      'title,visibility,description\n' +
      '"Story LF",community,"' +
      '\n=1+1' +
      '"\n' +
      '"Story CRLF",editors,"' +
      "\r\n+cmd|'/c calc'!A0" +
      '"\n' +
      '"Story Mixed",public,"' +
      ' \n\t@SUM(1,2)' +
      '"\n';
    const badStoriesRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText: storiesFormulaCsv,
      fields: { kind: 'stories' },
    });
    expect(badStoriesRes.status).toBe(201);
    const badStories = ImportManifestDetailResponseSchema.parse(
      await badStoriesRes.json()
    ).data;
    expect(badStories.canCommit).toBe(false);
    expect(badStories.validRowCount).toBe(0);
    expect(badStories.rowErrors).toHaveLength(3);
    expect(
      badStories.rowErrors.every(
        (e) => e.field === 'description' && e.code === 'formula_injection'
      )
    ).toBe(true);

    const safeMultilineRes = await postPreview(app, {
      cookie: cookies.editor,
      csvText:
        'name,description\n"Safe Multiline Place","\n<p>Safe valley notes</p>"\n',
      fields: { kind: 'places' },
    });
    expect(safeMultilineRes.status).toBe(201);
    const safeMultiline = ImportManifestDetailResponseSchema.parse(
      await safeMultilineRes.json()
    ).data;
    expect(safeMultiline.canCommit).toBe(true);
    expect(safeMultiline.validRowCount).toBe(1);
    expect(safeMultiline.errorCount).toBe(0);
  });

  it('recovers persisted previews on post-commit D1 exceptions and cleans bytes only when DB rows are verifiably absent', async () => {
    let throwBeforeD1Batch: Error | null = null;
    let throwAfterD1Batch: Error | null = null;
    const d1 = createRealD1Db(undefined, {
      onBeforeBatch: async () => {
        if (throwBeforeD1Batch) {
          const err = throwBeforeD1Batch;
          throwBeforeD1Batch = null;
          throw err;
        }
      },
      onAfterBatch: async () => {
        if (throwAfterD1Batch) {
          const err = throwAfterD1Batch;
          throwAfterD1Batch = null;
          throw err;
        }
      },
    });

    try {
      let d1Now = new Date('2026-07-01T23:50:00.000Z');
      const d1Tables = tablesFor(d1.db);
      const seed = await argon2Seed(TEST_DERIVED_KEY);
      const [comm] = await d1.db
        .insert(d1Tables.communities)
        .values({
          name: 'D1 Preview Recovery Comm',
          slug: 'd1-preview-recovery-comm',
          publicStories: false,
          isActive: true,
          createdAt: d1Now,
          updatedAt: d1Now,
        })
        .returning({ id: d1Tables.communities.id });
      await d1.db.insert(d1Tables.users).values({
        email: 'd1-preview-ed@example.test',
        username: 'd1_preview_ed',
        ...deriveUserIdentityColumns({
          email: 'd1-preview-ed@example.test',
          username: 'd1_preview_ed',
        }),
        firstName: 'D1',
        lastName: 'Preview',
        ...seed,
        role: 'editor',
        communityId: comm.id,
        isActive: true,
        createdAt: d1Now,
        updatedAt: d1Now,
      });

      const d1Mem = createListableMemoryStorage();
      const d1Cleanup = new MediaCleanupCoordinator(d1.db, d1Mem.storage, {
        now: () => d1Now,
      });
      const d1App = createHonoApp({
        repository: new HonoFoundationRepository(d1.db as any),
        storage: d1Mem.storage,
        mediaCleanup: d1Cleanup,
        publicOrigin: API_ORIGIN,
        corsOrigins: [CLIENT_ORIGIN],
        secureCookies: false,
        serverSecret: makeServerSecret(),
        now: () => d1Now,
      });

      const loginRes = await d1App.request(`${API_ORIGIN}/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: 'd1-preview-ed@example.test',
          communitySlug: 'd1-preview-recovery-comm',
          derivedKey: TEST_DERIVED_KEY,
        }),
      });
      expect(loginRes.status).toBe(200);
      const d1Cookie = (loginRes.headers.get('set-cookie') ?? '').split(
        ';'
      )[0]!;

      // 1. Pre-commit D1 batch() exception: rows are verifiably absent -> 500 + delete all uploaded bytes
      const preAbortCsv = 'name,photo\nPre Abort Place,pre-abort.png\n';
      const preAbortCsvSha = createHash('sha256')
        .update(preAbortCsv)
        .digest('hex');
      const pngSha = createHash('sha256').update(PNG_BYTES).digest('hex');
      throwBeforeD1Batch = new Error('D1_RPC_CONN_RESET_BEFORE_PREVIEW_SECRET');
      const preAbortRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvFilename: 'pre-abort.csv',
        csvText: preAbortCsv,
        fields: { kind: 'places' },
        mediaParts: [
          {
            filename: 'pre-abort.png',
            contentType: 'image/png',
            bytes: PNG_BYTES,
          },
        ],
      });
      expect(preAbortRes.status).toBe(500);
      const preAbortText = await preAbortRes.text();
      expect(JSON.parse(preAbortText)).toEqual({
        error: 'Internal server error',
      });
      expect(preAbortText).not.toContain(
        'D1_RPC_CONN_RESET_BEFORE_PREVIEW_SECRET'
      );
      expect(preAbortText).not.toContain('communities/');
      expect(preAbortText).not.toContain(preAbortCsvSha);
      expect(preAbortText).not.toContain(pngSha);
      expect(
        await d1.db
          .select()
          .from(d1Tables.importManifests)
          .where(eq(d1Tables.importManifests.communityId, comm.id))
      ).toHaveLength(0);
      expect(
        await d1.db
          .select()
          .from(d1Tables.files)
          .where(eq(d1Tables.files.communityId, comm.id))
      ).toHaveLength(0);
      expect(d1Mem.store.size).toBe(0);

      // 2. Post-commit D1 batch() exception (committed, ack lost):
      // recovers persisted preview -> 201, keeps all staged + source bytes, commits cleanly.
      const postCommitCsv =
        'name,photo\nPost Commit Ack Lost Place,post-commit-ack-lost.png\n';
      const postCommitCsvSha = createHash('sha256')
        .update(postCommitCsv)
        .digest('hex');
      throwAfterD1Batch = new Error(
        'D1_RPC_TIMEOUT_AFTER_PREVIEW_COMMIT_SECRET'
      );
      const postCommitRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvFilename: 'post-commit-ack-lost.csv',
        csvText: postCommitCsv,
        fields: { kind: 'places' },
        mediaParts: [
          {
            filename: 'post-commit-ack-lost.png',
            contentType: 'image/png',
            bytes: PNG_BYTES,
          },
        ],
      });
      expect(postCommitRes.status).toBe(201);
      const postCommitText = await postCommitRes.text();
      expect(postCommitText).not.toContain(
        'D1_RPC_TIMEOUT_AFTER_PREVIEW_COMMIT_SECRET'
      );
      expect(postCommitText).not.toContain('communities/');
      expect(postCommitText).not.toContain(postCommitCsvSha);
      expect(postCommitText).not.toContain(pngSha);
      const postCommitDetail = ImportManifestDetailResponseSchema.parse(
        JSON.parse(postCommitText)
      ).data;
      expect(postCommitDetail.status).toBe('previewed');
      expect(postCommitDetail.validRowCount).toBe(1);
      expect(postCommitDetail.canCommit).toBe(true);

      const [recoveredRow] = await d1.db
        .select()
        .from(d1Tables.importManifests)
        .where(
          and(
            eq(d1Tables.importManifests.id, postCommitDetail.id),
            eq(d1Tables.importManifests.communityId, comm.id)
          )
        );
      expect(recoveredRow?.status).toBe('previewed');
      expect(recoveredRow?.stagedFileIds).toHaveLength(1);
      const [recoveredSource] = await d1.db
        .select()
        .from(d1Tables.files)
        .where(eq(d1Tables.files.id, recoveredRow!.sourceFileId));
      const [recoveredStaged] = await d1.db
        .select()
        .from(d1Tables.files)
        .where(eq(d1Tables.files.id, recoveredRow!.stagedFileIds[0]!));
      expect(Boolean(recoveredSource?.isActive)).toBe(false);
      expect(Boolean(recoveredStaged?.isActive)).toBe(false);
      expect(d1Mem.store.size).toBe(2);
      expect(d1Mem.store.has(recoveredSource!.storageKey!)).toBe(true);
      expect(d1Mem.store.has(recoveredStaged!.storageKey!)).toBe(true);

      const previewAudits = await d1.db
        .select()
        .from(d1Tables.auditEntries)
        .where(
          and(
            eq(d1Tables.auditEntries.communityId, comm.id),
            eq(d1Tables.auditEntries.action, 'import.preview'),
            eq(d1Tables.auditEntries.outcome, 'success')
          )
        );
      expect(previewAudits).toHaveLength(1);

      const commitRecoveredRes = await d1App.request(
        `${API_ORIGIN}/v2/imports/${postCommitDetail.id}/commit`,
        {
          method: 'POST',
          headers: { cookie: d1Cookie, origin: CLIENT_ORIGIN },
        }
      );
      expect(commitRecoveredRes.status).toBe(200);
      const commitRecoveredDetail = ImportManifestDetailResponseSchema.parse(
        await commitRecoveredRes.json()
      ).data;
      expect(commitRecoveredDetail.status).toBe('committed');
      expect(commitRecoveredDetail.resultSummary?.createdPlaces).toBe(1);
      expect(
        await d1.db
          .select()
          .from(d1Tables.places)
          .where(
            and(
              eq(d1Tables.places.communityId, comm.id),
              eq(d1Tables.places.name, 'Post Commit Ack Lost Place')
            )
          )
      ).toHaveLength(1);

      // 3. Double-fault DB outage: post-commit D1 error AND recovery lookup fails
      // -> persistence is NOT verifiably absent, so keep bytes + return 500 cleanly.
      // Advance across UTC midnight within the 12h session window for the 1/day D1 limit.
      d1Now = new Date('2026-07-02T00:05:00.000Z');
      throwAfterD1Batch = new Error('D1_PRIMARY_TIMEOUT_SECRET');
      vi.spyOn(
        ImportsRepository.prototype,
        'getManifestBySourceFileId'
      ).mockRejectedValueOnce(new Error('D1_RECOVERY_LOOKUP_SECRET'));
      let doubleFaultRes: Response;
      try {
        doubleFaultRes = await postPreview(d1App, {
          cookie: d1Cookie,
          csvFilename: 'double-fault.csv',
          csvText: 'name,photo\nDouble Fault Preview Place,double-fault.png\n',
          fields: { kind: 'places' },
          mediaParts: [
            {
              filename: 'double-fault.png',
              contentType: 'image/png',
              bytes: PNG_BYTES,
            },
          ],
        });
      } finally {
        vi.restoreAllMocks();
      }
      expect(doubleFaultRes.status).toBe(500);
      const doubleFaultText = await doubleFaultRes.text();
      expect(JSON.parse(doubleFaultText)).toEqual({
        error: 'Internal server error',
      });
      expect(doubleFaultText).not.toContain('D1_PRIMARY_TIMEOUT_SECRET');
      expect(doubleFaultText).not.toContain('D1_RECOVERY_LOOKUP_SECRET');

      const allManifestsAfterDoubleFault = await d1.db
        .select()
        .from(d1Tables.importManifests)
        .where(eq(d1Tables.importManifests.communityId, comm.id));
      const doubleManifest = allManifestsAfterDoubleFault.find(
        (m) => m.id !== postCommitDetail.id
      );
      expect(doubleManifest?.status).toBe('previewed');
      const [doubleSource] = await d1.db
        .select()
        .from(d1Tables.files)
        .where(eq(d1Tables.files.id, doubleManifest!.sourceFileId));
      const [doubleStaged] = await d1.db
        .select()
        .from(d1Tables.files)
        .where(eq(d1Tables.files.id, doubleManifest!.stagedFileIds[0]!));
      expect(d1Mem.store.has(doubleSource!.storageKey!)).toBe(true);
      expect(d1Mem.store.has(doubleStaged!.storageKey!)).toBe(true);

      const getDoubleRes = await d1App.request(
        `${API_ORIGIN}/v2/imports/${doubleManifest!.id}`,
        {
          method: 'GET',
          headers: { cookie: d1Cookie },
        }
      );
      expect(getDoubleRes.status).toBe(200);
      const getDoubleDetail = ImportManifestDetailResponseSchema.parse(
        await getDoubleRes.json()
      ).data;
      expect(getDoubleDetail.status).toBe('previewed');

      const commitDoubleRes = await d1App.request(
        `${API_ORIGIN}/v2/imports/${doubleManifest!.id}/commit`,
        {
          method: 'POST',
          headers: { cookie: d1Cookie, origin: CLIENT_ORIGIN },
        }
      );
      expect(commitDoubleRes.status).toBe(200);
      const commitDoubleDetail = ImportManifestDetailResponseSchema.parse(
        await commitDoubleRes.json()
      ).data;
      expect(commitDoubleDetail.status).toBe('committed');
      expect(commitDoubleDetail.resultSummary?.createdPlaces).toBe(1);
    } finally {
      d1.sqlite.close();
    }

    // 4. Partial file-row persistence without manifest row:
    // keep bytes for persisted `files` rows and delete only unpersisted keys.
    const keysBeforePartial = new Set(memStore.keys());
    let partialSourceFileId = '';
    let partialSourceStorageKey = '';
    try {
      vi.spyOn(
        ImportsRepository.prototype,
        'createPreviewManifest'
      ).mockImplementationOnce(async (input) => {
        partialSourceFileId = input.sourceFile.id;
        partialSourceStorageKey = input.sourceFile.storageKey;
        await db.insert(tables.files).values({
          id: input.sourceFile.id,
          filename: input.sourceFile.id,
          originalName: input.sourceFile.originalName,
          path: input.sourceFile.storageKey,
          storageKey: input.sourceFile.storageKey,
          url: `/v2/media/${input.sourceFile.id}`,
          mimeType: input.sourceFile.mimeType,
          size: input.sourceFile.byteSize,
          byteSize: input.sourceFile.byteSize,
          checksum: input.sourceFile.checksum,
          communityId: input.communityId,
          uploadedBy: input.actorId,
          metadata: null,
          culturalRestrictions: null,
          isActive: false,
          createdAt: input.now,
          updatedAt: input.now,
        });
        throw new Error('PARTIAL_WRITE_SECRET');
      });

      const partialRes = await postPreview(app, {
        cookie: cookies.editor,
        csvFilename: 'partial-write.csv',
        csvText: 'name,photo\nPartial Write Place,orphan-media.png\n',
        fields: { kind: 'places' },
        mediaParts: [
          {
            filename: 'orphan-media.png',
            contentType: 'image/png',
            bytes: PNG_BYTES,
          },
        ],
      });
      expect(partialRes.status).toBe(500);
      const partialText = await partialRes.text();
      expect(JSON.parse(partialText)).toEqual({
        error: 'Internal server error',
      });
      expect(partialText).not.toContain('PARTIAL_WRITE_SECRET');

      const newKeysAfterPartial = [...memStore.keys()].filter(
        (key) => !keysBeforePartial.has(key)
      );
      expect(newKeysAfterPartial).toEqual([partialSourceStorageKey]);
    } finally {
      vi.restoreAllMocks();
      if (partialSourceFileId) {
        await db
          .delete(tables.files)
          .where(eq(tables.files.id, partialSourceFileId));
      }
      if (partialSourceStorageKey) {
        memStore.delete(partialSourceStorageKey);
      }
    }
  });

  it('rejects oversized per-row reference cells before resolving tokens and caps stored/returned rowErrors at MAX_IMPORT_ROW_ERRORS', async () => {
    // 1. 40,000 invalid IDs in place_ids and speaker_ids (~79,999 chars <= MAX_CSV_CELL_LENGTH),
    // plus a pair where place_ids (60) + place_names (60) exceeds MAX_IMPORT_STORY_EDGES_PER_ROW (100).
    const fortyThousandInvalidIds = Array.from(
      { length: 40_000 },
      () => '9'
    ).join(',');
    expect(fortyThousandInvalidIds.length).toBeLessThanOrEqual(80_000);
    const sixtyIds = Array.from({ length: 60 }, (_, i) => String(i + 1)).join(
      ','
    );
    const sixtyNames = Array.from({ length: 60 }, (_, i) => `Place ${i}`).join(
      '|'
    );

    const overflowCsv =
      'title,visibility,place_ids,place_names,speaker_ids,speaker_names\n' +
      `Overflow Places,community,"${fortyThousandInvalidIds}",,,\n` +
      `Overflow Speakers,community,,,"${fortyThousandInvalidIds}",\n` +
      `Overflow Combined Places,community,"${sixtyIds}","${sixtyNames}",,\n`;

    const overflowRes = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: 'overflow-refs.csv',
      csvText: overflowCsv,
      fields: { kind: 'stories' },
    });
    expect(overflowRes.status).toBe(201);
    const overflowData = ImportManifestDetailResponseSchema.parse(
      await overflowRes.json()
    ).data;
    expect(overflowData.canCommit).toBe(false);
    expect(overflowData.rowErrorsTruncated).toBe(false);
    expect(overflowData.errorCount).toBe(3);
    expect(overflowData.rowErrors).toHaveLength(3);
    expect(overflowData.rowErrors).toEqual([
      {
        row: 1,
        field: 'placeIds',
        code: 'too_many_refs',
        message: expect.stringContaining(
          String(MAX_IMPORT_STORY_EDGES_PER_ROW)
        ),
      },
      {
        row: 2,
        field: 'speakerIds',
        code: 'too_many_refs',
        message: expect.stringContaining(
          String(MAX_IMPORT_STORY_EDGES_PER_ROW)
        ),
      },
      {
        row: 3,
        field: 'placeIds',
        code: 'too_many_refs',
        message: expect.stringContaining(
          String(MAX_IMPORT_STORY_EDGES_PER_ROW)
        ),
      },
    ]);

    // 2. 1,250 invalid rows -> rowErrors capped at MAX_IMPORT_ROW_ERRORS (1,000) with rowErrorsTruncated=true
    const manyErrorsCsv =
      'title,visibility\n' +
      Array.from(
        { length: 1_250 },
        (_, i) => `Bad Audience Story ${i + 1},unknown_group_${i + 1}`
      ).join('\n') +
      '\n';

    const manyErrorsRes = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: 'many-row-errors.csv',
      csvText: manyErrorsCsv,
      fields: { kind: 'stories' },
    });
    expect(manyErrorsRes.status).toBe(201);
    const manyErrorsData = ImportManifestDetailResponseSchema.parse(
      await manyErrorsRes.json()
    ).data;
    expect(manyErrorsData.canCommit).toBe(false);
    expect(manyErrorsData.rowCount).toBe(1_250);
    expect(manyErrorsData.validRowCount).toBe(0);
    expect(manyErrorsData.errorCount).toBe(1_250);
    expect(manyErrorsData.rowErrorsTruncated).toBe(true);
    expect(manyErrorsData.rowErrors).toHaveLength(MAX_IMPORT_ROW_ERRORS);

    const [persistedManyErrors] = await db
      .select({ rowErrors: tables.importManifests.rowErrors })
      .from(tables.importManifests)
      .where(eq(tables.importManifests.id, manyErrorsData.id));
    expect(persistedManyErrors?.rowErrors).toHaveLength(MAX_IMPORT_ROW_ERRORS);
  });

  it('preserves a quoted empty row ("") in one-column CSV instead of silently dropping it as a blank line', async () => {
    const res = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: 'quoted-empty-row.csv',
      csvText: 'name\nGood Place\n""\n',
      fields: { kind: 'places' },
    });
    expect(res.status).toBe(201);
    const data = ImportManifestDetailResponseSchema.parse(
      await res.json()
    ).data;
    expect(data.rowCount).toBe(2);
    expect(data.validRowCount).toBe(1);
    expect(data.errorCount).toBe(1);
    expect(data.canCommit).toBe(false);
    expect(data.rowErrors).toEqual([
      {
        row: 2,
        field: 'name',
        code: 'missing_required',
        message: expect.any(String),
      },
    ]);
  });

  it('bounds every real Drizzle-compiled D1 statement size and rejects near-100 KiB story descriptions at preview', async () => {
    const recordedStatements: Array<{ sql: string; params: unknown[] }> = [];
    const d1 = createRealD1Db(undefined, {
      recordedStatementsOut: recordedStatements,
    });
    try {
      const d1Now = new Date('2026-06-15T12:00:00.000Z');
      const d1Tables = tablesFor(d1.db);
      const seed = await argon2Seed(TEST_DERIVED_KEY);
      const [comm] = await d1.db
        .insert(d1Tables.communities)
        .values({
          name: 'D1 Size Comm',
          slug: 'd1-size-comm',
          publicStories: false,
          isActive: true,
          createdAt: d1Now,
          updatedAt: d1Now,
        })
        .returning({ id: d1Tables.communities.id });
      await d1.db.insert(d1Tables.users).values({
        email: 'd1-size@example.test',
        username: 'd1_size',
        ...deriveUserIdentityColumns({
          email: 'd1-size@example.test',
          username: 'd1_size',
        }),
        firstName: 'Size',
        lastName: 'Editor',
        ...seed,
        role: 'editor',
        communityId: comm.id,
        isActive: true,
        createdAt: d1Now,
        updatedAt: d1Now,
      });

      const d1Mem = createListableMemoryStorage();
      const d1App = createHonoApp({
        repository: new HonoFoundationRepository(d1.db),
        storage: d1Mem.storage,
        mediaCleanup: new MediaCleanupCoordinator(d1.db, d1Mem.storage),
        publicOrigin: API_ORIGIN,
        corsOrigins: [CLIENT_ORIGIN],
        secureCookies: false,
        serverSecret: makeServerSecret(),
        now: () => d1Now,
      });
      const loginRes = await d1App.request(`${API_ORIGIN}/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: 'd1-size@example.test',
          communitySlug: 'd1-size-comm',
          derivedKey: TEST_DERIVED_KEY,
        }),
      });
      expect(loginRes.status).toBe(200);
      const d1Cookie = (loginRes.headers.get('set-cookie') ?? '').split(
        ';'
      )[0]!;

      // 1. Over-boundary story description (~100.6 KiB across description + descriptionPlain):
      // valid (< 20,000 code points), yet real D1 story INSERT exceeds 102,400 bytes -> 422 at preview.
      const overDesc = 'ᐊ'.repeat(16_770);
      const overRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvFilename: 'over-100k-story.csv',
        csvText:
          'title,visibility,description,interview_location_name,interviewer_name\n' +
          `Boundary Story,community,"<p>${overDesc}</p>",New Boundary Place,New Boundary Speaker\n`,
        fields: { kind: 'stories' },
      });
      expect(overRes.status).toBe(422);
      const overBody = (await overRes.json()) as {
        code: string;
        details: {
          violations: Array<{ limit: string }>;
          commitPlan: { maxStatementBytes: number };
        };
      };
      expect(overBody.code).toBe('d1_budget_exceeded');
      expect(overBody.details.commitPlan.maxStatementBytes).toBeGreaterThan(
        D1_MAX_STATEMENT_BYTES
      );
      expect(overBody.details.violations.map((v) => v.limit)).toContain(
        'max_statement_bytes'
      );
      expect(d1Mem.store.size).toBe(0);

      // Reproduce the review's three-place manifest boundary with a 180-byte
      // source filename. Tune the JSON payload independently of planner output.
      const placeDescriptions = [16_000, 16_000, 16_000];
      const placesCsv = () =>
        'name,description\n' +
        placeDescriptions
          .map((length, i) => `Boundary Place ${i},${'x'.repeat(length)}\n`)
          .join('');
      recordedStatements.length = 0;
      const baselineRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvFilename: 'x'.repeat(176) + '.csv',
        csvText: placesCsv(),
        fields: { kind: 'places' },
      });
      expect(baselineRes.status).toBe(201);
      const baseline = ImportManifestDetailResponseSchema.parse(
        await baselineRes.json()
      ).data;
      const [baselineRow] = await d1.db
        .select()
        .from(d1Tables.importManifests)
        .where(eq(d1Tables.importManifests.id, baseline.id));
      const baselinePayloadBytes = new TextEncoder().encode(
        JSON.stringify({
          mappings: baselineRow!.mappings,
          normalizedRows: baselineRow!.normalizedRows,
          rowErrors: baselineRow!.rowErrors,
          stagedFileIds: baselineRow!.stagedFileIds,
        })
      ).byteLength;
      const baselinePlan = planImportCommit({
        normalizedData: baselineRow!.normalizedRows as never,
        stagedFileIds: baselineRow!.stagedFileIds,
        sourceFileName: baselineRow!.sourceFileName,
        manifestPayloadBytes: baselinePayloadBytes,
        sourceFilePayloadBytes: 580,
      });
      const manifestStatement = recordedStatements[1]!;
      const actualManifestBytes =
        new TextEncoder().encode(manifestStatement.sql).byteLength +
        manifestStatement.params.reduce<number>(
          (sum, value) =>
            sum +
            2 +
            (value === null
              ? 4
              : new TextEncoder().encode(String(value)).byteLength),
          0
        );
      expect(
        baselinePlan.previewStatements[1]!.statementBytes
      ).toBeGreaterThanOrEqual(actualManifestBytes);

      // Each added ASCII character is bound twice: HTML and plain text.
      placeDescriptions[2]! += Math.floor((101_371 - baselinePayloadBytes) / 2);
      const filenameBoundaryRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvFilename: 'x'.repeat(176) + '.csv',
        csvText: placesCsv(),
        fields: { kind: 'places' },
      });
      expect(filenameBoundaryRes.status).toBe(422);
      const filenameBoundaryBody = (await filenameBoundaryRes.json()) as {
        code: string;
        details: { violations: Array<{ limit: string }> };
      };
      expect(filenameBoundaryBody.code).toBe('d1_budget_exceeded');
      expect(
        filenameBoundaryBody.details.violations.map((v) => v.limit)
      ).toContain('max_statement_bytes');
      // Rejection leaves only the baseline CSV, with no new manifest/files.
      expect(d1Mem.store.size).toBe(1);

      // 2. Just below the boundary: preview succeeds (201), commits (200),
      // and every planned statement size >= actual compiled SQL + bound param bytes.
      const safeDesc = 'ᐊ'.repeat(16_600);
      recordedStatements.length = 0;
      const underRes = await postPreview(d1App, {
        cookie: d1Cookie,
        csvFilename: 'under-100k-story.csv',
        csvText:
          'title,visibility,description,interview_location_name,interviewer_name,place_names,speaker_names,media,external_media_links\n' +
          `Safe Boundary Story,community,"<p>${safeDesc}</p>",Safe Loc,Safe Spk,Safe Loc,Safe Spk,safe-pic.png,https://example.org/safe\n`,
        fields: { kind: 'stories' },
        mediaParts: [
          {
            filename: 'safe-pic.png',
            contentType: 'image/png',
            bytes: PNG_BYTES,
          },
        ],
      });
      expect(underRes.status).toBe(201);
      const underDetail = ImportManifestDetailResponseSchema.parse(
        await underRes.json()
      ).data;
      expect(underDetail.commitPlan.withinD1Budget).toBe(true);

      const previewActualStmts = [...recordedStatements];
      recordedStatements.length = 0;

      const commitRes = await d1App.request(
        `${API_ORIGIN}/v2/imports/${underDetail.id}/commit`,
        {
          method: 'POST',
          headers: { cookie: d1Cookie, origin: CLIENT_ORIGIN },
        }
      );
      expect(commitRes.status).toBe(200);
      const commitActualStmts = [...recordedStatements];

      const [manifestRow] = await d1.db
        .select()
        .from(d1Tables.importManifests)
        .where(eq(d1Tables.importManifests.id, underDetail.id));
      const enc = new TextEncoder();
      const manifestPayloadBytes = enc.encode(
        JSON.stringify({
          mappings: manifestRow!.mappings,
          normalizedRows: manifestRow!.normalizedRows,
          rowErrors: manifestRow!.rowErrors,
          stagedFileIds: manifestRow!.stagedFileIds,
        })
      ).byteLength;
      const sourceFilePayloadBytes =
        400 +
        enc.encode(manifestRow!.sourceFileName ?? 'import.csv').byteLength;
      const plan = planImportCommit({
        normalizedData: manifestRow!.normalizedRows as never,
        stagedFileIds: manifestRow!.stagedFileIds,
        sourceFileName: manifestRow!.sourceFileName,
        manifestPayloadBytes,
        sourceFilePayloadBytes,
      });

      const actualStmtBytes = (stmt: { sql: string; params: unknown[] }) =>
        enc.encode(stmt.sql).byteLength +
        stmt.params.reduce<number>(
          (sum, val) =>
            sum +
            2 +
            (val === null || val === undefined
              ? 4
              : typeof val === 'string'
                ? enc.encode(val).byteLength
                : String(val).length),
          0
        );

      expect(previewActualStmts).toHaveLength(plan.previewStatements.length);
      for (let i = 0; i < previewActualStmts.length; i++) {
        expect(
          plan.previewStatements[i]!.statementBytes
        ).toBeGreaterThanOrEqual(actualStmtBytes(previewActualStmts[i]!));
        expect(plan.previewStatements[i]!.boundParams).toBeGreaterThanOrEqual(
          previewActualStmts[i]!.params.length
        );
      }

      expect(commitActualStmts).toHaveLength(plan.commitStatements.length);
      for (let i = 0; i < commitActualStmts.length; i++) {
        expect(plan.commitStatements[i]!.statementBytes).toBeGreaterThanOrEqual(
          actualStmtBytes(commitActualStmts[i]!)
        );
        expect(plan.commitStatements[i]!.boundParams).toBeGreaterThanOrEqual(
          commitActualStmts[i]!.params.length
        );
      }
    } finally {
      d1.sqlite.close();
    }
  });

  // #326: a preview whose media cells name existing files by UUID carries a
  // guard on its file-row statement, that every named file is still an
  // active, unrestricted file of the community when the batch runs. The
  // guard's id list grows with the CSV, so the plan has to count it, or a
  // preview near the statement limit is admitted and fails on real D1.
  it('counts the named-file guard of a D1 preview file-row statement in the plan', async () => {
    const recordedStatements: Array<{ sql: string; params: unknown[] }> = [];
    const d1 = createRealD1Db(undefined, {
      recordedStatementsOut: recordedStatements,
    });
    try {
      const d1Now = new Date('2026-06-15T12:00:00.000Z');
      const d1Tables = tablesFor(d1.db);
      const seed = await argon2Seed(TEST_DERIVED_KEY);
      const [comm] = await d1.db
        .insert(d1Tables.communities)
        .values({
          name: 'D1 Named File Comm',
          slug: 'd1-named-file-comm',
          publicStories: false,
          isActive: true,
          createdAt: d1Now,
          updatedAt: d1Now,
        })
        .returning({ id: d1Tables.communities.id });
      const [editor] = await d1.db
        .insert(d1Tables.users)
        .values({
          email: 'd1-named@example.test',
          username: 'd1_named',
          ...deriveUserIdentityColumns({
            email: 'd1-named@example.test',
            username: 'd1_named',
          }),
          firstName: 'Named',
          lastName: 'Editor',
          ...seed,
          role: 'editor',
          communityId: comm!.id,
          isActive: true,
          createdAt: d1Now,
          updatedAt: d1Now,
        })
        .returning({ id: d1Tables.users.id });

      // 300 distinct uploads, each named by one media cell, and one named by
      // two: the guard lists each file once.
      const count = 300;
      const namedIds: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const id = randomUUID();
        const storageKey = `communities/${comm!.id}/media/${id}`;
        await d1.db.insert(d1Tables.files).values({
          id,
          filename: id,
          originalName: `${id}.png`,
          path: storageKey,
          storageKey,
          url: `/v2/media/${id}`,
          mimeType: 'image/png',
          size: PNG_BYTES.byteLength,
          byteSize: PNG_BYTES.byteLength,
          checksum: createHash('sha256').update(PNG_BYTES).digest('hex'),
          communityId: comm!.id,
          uploadedBy: editor!.id,
          isActive: true,
          createdAt: d1Now,
          updatedAt: d1Now,
        });
        namedIds.push(id);
      }
      const d1Mem = createListableMemoryStorage();
      const d1App = createHonoApp({
        repository: new HonoFoundationRepository(d1.db),
        storage: d1Mem.storage,
        mediaCleanup: new MediaCleanupCoordinator(d1.db, d1Mem.storage),
        publicOrigin: API_ORIGIN,
        corsOrigins: [CLIENT_ORIGIN],
        secureCookies: false,
        serverSecret: makeServerSecret(),
        now: () => d1Now,
      });
      const loginRes = await d1App.request(`${API_ORIGIN}/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: 'd1-named@example.test',
          communitySlug: 'd1-named-file-comm',
          derivedKey: TEST_DERIVED_KEY,
        }),
      });
      expect(loginRes.status).toBe(200);
      const d1Cookie = (loginRes.headers.get('set-cookie') ?? '').split(
        ';'
      )[0]!;

      recordedStatements.length = 0;
      const res = await postPreview(d1App, {
        cookie: d1Cookie,
        csvFilename: 'named.csv',
        csvText:
          'name,photo\n' +
          namedIds.map((id, i) => `Named Place ${i},${id}\n`).join('') +
          `Named Twice,${namedIds[0]}\n`,
        fields: { kind: 'places' },
      });
      expect(res.status).toBe(201);
      const detail = ImportManifestDetailResponseSchema.parse(
        await res.json()
      ).data;
      expect(detail.mediaSummary.existingReferencedCount).toBe(count);
      expect(detail.mediaSummary.totalAttachmentRefs).toBe(count + 1);

      const [manifestRow] = await d1.db
        .select()
        .from(d1Tables.importManifests)
        .where(eq(d1Tables.importManifests.id, detail.id));
      const plan = planImportCommit({
        normalizedData: manifestRow!.normalizedRows as never,
        stagedFileIds: manifestRow!.stagedFileIds,
        sourceFileName: manifestRow!.sourceFileName,
        manifestPayloadBytes: new TextEncoder().encode(
          JSON.stringify({
            mappings: manifestRow!.mappings,
            normalizedRows: manifestRow!.normalizedRows,
            rowErrors: manifestRow!.rowErrors,
            stagedFileIds: manifestRow!.stagedFileIds,
          })
        ).byteLength,
        sourceFilePayloadBytes:
          400 + new TextEncoder().encode('named.csv').byteLength,
      });

      // The batch is the file row, the manifest and the audit entry, in plan
      // order, and the file-row statement carries the named-file guard with
      // exactly one bound id list.
      expect(recordedStatements).toHaveLength(plan.previewStatements.length);
      const [fileRow] = recordedStatements;
      expect(fileRow!.sql).toContain('json_each(?)');
      const guardJson = fileRow!.params.find(
        (value) => typeof value === 'string' && value.startsWith('["')
      ) as string;
      expect(new Set(JSON.parse(guardJson) as string[]).size).toBe(count);

      const enc = new TextEncoder();
      for (let i = 0; i < recordedStatements.length; i += 1) {
        const stmt = recordedStatements[i]!;
        const actualBytes =
          enc.encode(stmt.sql).byteLength +
          stmt.params.reduce<number>(
            (sum, val) =>
              sum +
              2 +
              (val === null || val === undefined
                ? 4
                : typeof val === 'string'
                  ? enc.encode(val).byteLength
                  : String(val).length),
            0
          );
        expect(
          plan.previewStatements[i]!.statementBytes,
          `statement ${plan.previewStatements[i]!.label}`
        ).toBeGreaterThanOrEqual(actualBytes);
        expect(
          plan.previewStatements[i]!.boundParams,
          `params ${plan.previewStatements[i]!.label}`
        ).toBeGreaterThanOrEqual(stmt.params.length);
        expect(stmt.params.length).toBeLessThanOrEqual(100);
        expect(actualBytes).toBeLessThanOrEqual(D1_MAX_STATEMENT_BYTES);
      }
    } finally {
      d1.sqlite.close();
    }
  });

  it('caps open previews per community across Node SQLite and concurrent D1 batch races without leaking bytes', async () => {
    const storeKeysBefore = new Set(memStore.keys());
    const createdIds: number[] = [];

    // 1. Fill up to MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY (5) in ownCommunity
    for (let i = 0; i < MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY; i += 1) {
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvFilename: `open-${i}.csv`,
        csvText: `name\nOpen Preview Place ${i}\n`,
        fields: { kind: 'places' },
      });
      expect(res.status).toBe(201);
      const parsed = ImportManifestDetailResponseSchema.parse(await res.json());
      createdIds.push(parsed.data.id);
    }

    // 2. 6th open preview with staged media -> 429 and all uploaded bytes rolled back
    const keysBeforeOverflow = new Set(memStore.keys());
    const sixthRes = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: 'open-overflow.csv',
      csvText: 'name,photo\nOverflow Place,overflow.png\n',
      fields: { kind: 'places' },
      mediaParts: [
        {
          filename: 'overflow.png',
          contentType: 'image/png',
          bytes: PNG_BYTES,
        },
      ],
    });
    expect(sixthRes.status).toBe(429);
    const sixthBody = (await sixthRes.json()) as {
      code?: string;
      error?: string;
    };
    expect(sixthBody.code).toBe('too_many_open_previews');
    expect(new Set(memStore.keys())).toEqual(keysBeforeOverflow);

    // 3. Another community can still preview independently (limit is per-community)
    const foreignRes = await postPreview(app, {
      cookie: cookies.foreign,
      csvFilename: 'foreign-open.csv',
      csvText: 'name\nForeign Open Place\n',
      fields: { kind: 'places' },
    });
    expect(foreignRes.status).toBe(201);

    // 4. Discarding one open preview frees a slot for the next preview
    const discardRes = await app.request(
      `${API_ORIGIN}/v2/imports/${createdIds[0]}`,
      {
        method: 'DELETE',
        headers: { cookie: cookies.editor, origin: CLIENT_ORIGIN },
      }
    );
    expect(discardRes.status).toBe(200);
    const afterDiscardRes = await postPreview(app, {
      cookie: cookies.editor,
      csvFilename: 'after-discard.csv',
      csvText: 'name\nAfter Discard Place\n',
      fields: { kind: 'places' },
    });
    expect(afterDiscardRes.status).toBe(201);
    expect(memStore.size).toBeGreaterThanOrEqual(storeKeysBefore.size);

    // 5. Concurrent barrier-synchronized race at limit - 1 on real D1 driver:
    // exactly one 201 and one 429, loser cleans staged bytes, <= 100 params/stmt
    let arrived = 0;
    let barrierActive = false;
    let releaseBarrier!: () => void;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const boundCounts: number[] = [];
    const d1 = createRealD1Db(boundCounts, {
      onBeforeBatch: async () => {
        if (!barrierActive) return;
        arrived += 1;
        if (arrived >= 2) {
          barrierActive = false;
          releaseBarrier();
        } else {
          await barrierPromise;
        }
      },
    });
    try {
      const d1Now = new Date('2026-07-05T12:00:00.000Z');
      const d1Tables = tablesFor(d1.db);
      const seed = await argon2Seed(TEST_DERIVED_KEY);
      const [comm] = await d1.db
        .insert(d1Tables.communities)
        .values({
          name: 'D1 Cap Race Comm',
          slug: 'd1-cap-race-comm',
          publicStories: false,
          isActive: true,
          createdAt: d1Now,
          updatedAt: d1Now,
        })
        .returning({ id: d1Tables.communities.id });
      await d1.db.insert(d1Tables.users).values({
        email: 'd1-cap-race@example.test',
        username: 'd1_cap_race',
        ...deriveUserIdentityColumns({
          email: 'd1-cap-race@example.test',
          username: 'd1_cap_race',
        }),
        firstName: 'D1',
        lastName: 'Race',
        ...seed,
        role: 'editor',
        communityId: comm.id,
        isActive: true,
        createdAt: d1Now,
        updatedAt: d1Now,
      });

      const d1Mem = createListableMemoryStorage();
      const d1App = createHonoApp({
        repository: new HonoFoundationRepository(d1.db as any),
        storage: d1Mem.storage,
        mediaCleanup: new MediaCleanupCoordinator(d1.db, d1Mem.storage, {
          now: () => d1Now,
        }),
        publicOrigin: API_ORIGIN,
        corsOrigins: [CLIENT_ORIGIN],
        secureCookies: false,
        serverSecret: makeServerSecret(),
        now: () => d1Now,
      });
      const loginRes = await d1App.request(`${API_ORIGIN}/v2/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: 'd1-cap-race@example.test',
          communitySlug: 'd1-cap-race-comm',
          derivedKey: TEST_DERIVED_KEY,
        }),
      });
      expect(loginRes.status).toBe(200);
      const d1Cookie = (loginRes.headers.get('set-cookie') ?? '').split(
        ';'
      )[0]!;

      // Create MAX - 1 (4) open previews first
      for (let i = 0; i < MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY - 1; i += 1) {
        const seedRes = await postPreview(d1App, {
          cookie: d1Cookie,
          csvFilename: `seed-${i}.csv`,
          csvText: `name\nD1 Seed ${i}\n`,
          fields: { kind: 'places' },
        });
        expect(seedRes.status).toBe(201);
      }

      const storeCountBeforeRace = d1Mem.store.size;
      boundCounts.length = 0;
      barrierActive = true;
      const [raceA, raceB] = await Promise.all([
        postPreview(d1App, {
          cookie: d1Cookie,
          csvFilename: 'race-a.csv',
          csvText: 'name,photo\nRace A,race-a.png\n',
          fields: { kind: 'places' },
          mediaParts: [
            {
              filename: 'race-a.png',
              contentType: 'image/png',
              bytes: PNG_BYTES,
            },
          ],
        }),
        postPreview(d1App, {
          cookie: d1Cookie,
          csvFilename: 'race-b.csv',
          csvText: 'name,photo\nRace B,race-b.png\n',
          fields: { kind: 'places' },
          mediaParts: [
            {
              filename: 'race-b.png',
              contentType: 'image/png',
              bytes: PNG_BYTES,
            },
          ],
        }),
      ]);

      const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 429]);
      const loserRes = raceA.status === 429 ? raceA : raceB;
      expect(((await loserRes.json()) as { code?: string }).code).toBe(
        'too_many_open_previews'
      );

      const previewedRows = await d1.db
        .select({ id: d1Tables.importManifests.id })
        .from(d1Tables.importManifests)
        .where(
          and(
            eq(d1Tables.importManifests.communityId, comm.id),
            eq(d1Tables.importManifests.status, 'previewed')
          )
        );
      expect(previewedRows).toHaveLength(
        MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY
      );
      // Winner kept 2 stored files (source CSV + staged photo); loser cleaned both.
      expect(d1Mem.store.size).toBe(storeCountBeforeRace + 2);
      expect(Math.max(...boundCounts)).toBeLessThanOrEqual(100);
    } finally {
      d1.sqlite.close();
    }
  });

  describe('legacy Rails sample CSVs (GAP-07)', () => {
    const PLACE_HEADER = 'name,type_of_place,description,region,long,lat,media';
    const SPEAKER_HEADER = 'name,birthdate,birthplace,media';
    const STORY_HEADER =
      'name,description,speakers,places,interview_location,date_interviewed,interviewer,language,media,permission_level';

    async function preview(
      kind: string,
      csvText: string,
      extra: {
        fields?: Record<string, string>;
        mediaParts?: Parameters<typeof postPreview>[1]['mediaParts'];
      } = {}
    ) {
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvText,
        fields: { kind, ...extra.fields },
        mediaParts: extra.mediaParts,
      });
      expect(res.status).toBe(201);
      const { data } = ImportManifestDetailResponseSchema.parse(
        await res.json()
      );
      const [manifest] = await db
        .select()
        .from(tables.importManifests)
        .where(eq(tables.importManifests.id, data.id));
      return { data, rows: (manifest!.normalizedRows as any).rows };
    }

    const png = (filename: string) => ({
      filename,
      contentType: 'image/png',
      bytes: PNG_BYTES,
    });

    it('auto-maps the places sample', async () => {
      const { data, rows } = await preview(
        'places',
        `${PLACE_HEADER}\nLegacy Falls,Community Center,About it,brazil,-48.50227,-1.45498,falls.png\n`,
        { mediaParts: [png('falls.png')] }
      );
      expect(data.errorCount).toBe(0);
      expect(data.unmappedHeaders).toEqual([]);
      expect(rows[0]).toMatchObject({
        latitude: -1.45498,
        longitude: -48.50227,
        typeOfPlace: 'Community Center',
      });
      expect(rows[0].attachments).toMatchObject([{ role: 'place_photo' }]);
    });

    it('auto-maps the speakers sample and keeps the date of a Rails datetime', async () => {
      const { data, rows } = await preview(
        'speakers',
        `${SPEAKER_HEADER}\nLegacy Ana,1950-10-13 00:00:00 UTC,"Anapolis, GO",ana.png\nLegacy Bo,1961-02-03,,\n`,
        { mediaParts: [png('ana.png')] }
      );
      expect(data.errorCount).toBe(0);
      expect(data.unmappedHeaders).toEqual([]);
      expect(rows.map((r: any) => r.birthDate)).toEqual([
        '1950-10-13',
        '1961-02-03',
      ]);
      expect(rows[0].birthplaceRef).toMatchObject({ name: 'Anapolis, GO' });
      expect(rows[0].attachments).toMatchObject([{ role: 'speaker_photo' }]);
    });

    it('rejects an impossible birthdate inside a datetime', async () => {
      const { data } = await preview(
        'speakers',
        `${SPEAKER_HEADER}\nLegacy Cy,1950-02-30 00:00:00,,\n`
      );
      expect(data.errorCount).toBe(1);
    });

    const storyCsv = `${STORY_HEADER}\nLegacy Story,About,"Rui, Sam","North Bend, South Bend",Studio,2023-09-25 00:00:00 UTC,Alice,en,"one.png, two.png",user_only\n`;

    it('splits the stories sample on commas only when listDelimiter is ","', async () => {
      const { data, rows } = await preview('stories', storyCsv, {
        fields: {
          listDelimiter: ',',
          audienceMapping: JSON.stringify({ user_only: 'community' }),
        },
        mediaParts: [png('one.png'), png('two.png')],
      });
      expect(data.errorCount).toBe(0);
      expect(data.unmappedHeaders).toEqual([]);
      expect(rows[0]).toMatchObject({
        visibility: 'community',
        dateInterviewed: '2023-09-25T00:00:00.000Z',
      });
      expect(rows[0].placeRefs.map((r: any) => r.name)).toEqual([
        'North Bend',
        'South Bend',
      ]);
      expect(rows[0].speakerRefs.map((r: any) => r.name)).toEqual([
        'Rui',
        'Sam',
      ]);
      expect(rows[0].attachments).toHaveLength(2);
    });

    it('reads Rails datetimes in dateInterviewed as UTC unless offset', async () => {
      const { data, rows } = await preview(
        'stories',
        'title,visibility,date_interviewed\nZoneless,editors,2023-09-25 10:00:00\nOffset,editors,2023-09-25 10:00:00 -0300\n'
      );
      expect(data.errorCount).toBe(0);
      expect(rows.map((r: any) => r.dateInterviewed)).toEqual([
        '2023-09-25T10:00:00.000Z',
        '2023-09-25T13:00:00.000Z',
      ]);
    });

    it('keeps commas inside names by default', async () => {
      const { rows } = await preview(
        'stories',
        'name,permission_level,places,speakers\nDefault Split,editor_only,"Rio Verde, GO","Smith, Jr."\n',
        {
          fields: {
            audienceMapping: JSON.stringify({ editor_only: 'editors' }),
          },
        }
      );
      expect(rows[0].placeRefs.map((r: any) => r.name)).toEqual([
        'Rio Verde, GO',
      ]);
      expect(rows[0].speakerRefs.map((r: any) => r.name)).toEqual([
        'Smith, Jr.',
      ]);
    });

    it('never gives a legacy permission_level an audience without audienceMapping', async () => {
      const { data } = await preview(
        'stories',
        'name,permission_level\nUnmapped,anonymous\nBlank,\n'
      );
      expect(data.validRowCount).toBe(0);
      expect(data.errorCount).toBe(2);
    });

    it('prefers a canonical header over its legacy alias', async () => {
      const { data, rows } = await preview(
        'stories',
        'name,title,visibility\nLegacy Name,Canonical Title,editors\n'
      );
      expect(rows[0].title).toBe('Canonical Title');
      expect(data.unmappedHeaders).toEqual(['name']);
    });

    it('applies no legacy alias to a file that has a V2-only header', async () => {
      const stories = await preview(
        'stories',
        'title,visibility,interviewer_id,interviewer,place_ids,places,speaker_ids,speakers,interview_location_id,interview_location,desc\n' +
          `Current Story,editors,${existingOwnSpeakerId},A Reader,${existingOwnPlaceId},"North, South",${existingOwnSpeakerId},"Rui, Sam",${existingOwnPlaceId},The Hall,note\n`
      );
      expect(stories.data.errorCount).toBe(0);
      expect(stories.data.unmappedHeaders).toEqual([
        'interviewer',
        'places',
        'speakers',
        'interview_location',
        'desc',
      ]);
      expect(stories.data.relatedRecords).toMatchObject({
        placesToCreateCount: 0,
        speakersToCreateCount: 0,
      });

      const places = await preview(
        'places',
        'name,latitude,longitude,lat,media\nCurrent Place,1,2,3,unstaged.png\n'
      );
      expect(places.data.errorCount).toBe(0);
      expect(places.data.unmappedHeaders).toEqual(['lat', 'media']);
    });

    it('rejects any other listDelimiter', async () => {
      const res = await postPreview(app, {
        cookie: cookies.editor,
        csvText: 'name\nAlpha\n',
        fields: { kind: 'places', listDelimiter: ';' },
      });
      expect(res.status).toBe(400);
    });
  });
});
