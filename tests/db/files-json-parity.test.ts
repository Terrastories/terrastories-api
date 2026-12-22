/**
 * #192 slice 2 — files.metadata and files.cultural_restrictions are JSON
 * columns on every backend: jsonb on PostgreSQL, a tolerant custom `text`
 * type on SQLite/D1 (a plain TEXT column holding JSON text — no DDL changed;
 * see the Greptile P1 note in src/db/schema/files.ts on why `mode: 'json'`
 * cannot be used here).
 *
 * A writer passes the OBJECT and storage holds the JSON value itself: a jsonb
 * object on PostgreSQL, single-encoded JSON text on SQLite. V1 pre-encoded
 * with JSON.stringify() before the insert, which PostgreSQL kept as a jsonb
 * STRING scalar carrying the JSON text. Rows like that already exist, so a
 * read must still decode a stored string — and a legacy restriction must stay
 * held. Both halves are proven on both backends.
 *
 * The PostgreSQL half runs only when QA_POSTGRES_URL and
 * ALLOW_POSTGRES_TEST_RESET select a dedicated test database (the opt-in
 * tests/hono/null-email-users.test.ts uses). CI covers PostgreSQL through
 * scripts/test-db-backend.ts (repository contract) and
 * scripts/test-postgres-migration-regressions.ts (migration 0021).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import sharp from 'sharp';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { MultipartFile } from '@fastify/multipart';
import type postgres from 'postgres';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import { createPostgresClient, type Database } from '../../src/db/index.js';
import { eq } from 'drizzle-orm';
import { tablesFor } from '../../src/db/dialect.js';
import type { CulturalRestrictions } from '../../src/db/schema/files.js';
import { CommunityRepository } from '../../src/repositories/community.repository.js';
import { CommunityExportRepository } from '../../src/repositories/community-export.repository.js';
import { buildCommunityExportManifest } from '../../src/services/community-export-manifest.js';
import { FileRepository } from '../../src/repositories/file.repository.js';
import type { FoundationUser } from '../../src/repositories/hono-foundation.repository.js';
import { ImportsRepository } from '../../src/repositories/imports.repository.js';
import { MediaWritesRepository } from '../../src/repositories/media-writes.repository.js';
import { UserRepository } from '../../src/repositories/user.repository.js';
import { FileService } from '../../src/services/file.service.js';
import type { FileUploadConfig } from '../../src/shared/config/types.js';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';

const pgDecision = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);
// Narrowed once: the PostgreSQL suite below is skipped unless this is set.
const pgUrl = pgDecision.status === 'ready' ? pgDecision.url : null;

/** What the two columns hold, read straight from the table. */
interface StoredJson {
  metadataText: string | null;
  restrictionsText: string | null;
  /** jsonb_typeof() on PostgreSQL, json_type() on SQLite; null for SQL NULL. */
  metadataKind: string | null;
  restrictionsKind: string | null;
}

interface RawRow {
  communityId: number;
  uploadedBy: number;
  /** The TEXT the column must carry; null for SQL NULL. */
  metadataText: string | null;
  restrictionsText: string | null;
}

interface Backend {
  db: Database;
  /** Read the stored form, bypassing every column decoder. */
  stored(fileId: string): Promise<StoredJson>;
  /**
   * Write a row the way an older writer did, bypassing every column encoder.
   * On PostgreSQL the text is carried as a jsonb string scalar — the shape
   * V1 stored there; on SQLite it is the column's TEXT as given.
   */
  insertRaw(row: RawRow): Promise<{ id: string; path: string }>;
}

const insertColumns = `id, filename, original_name, path, url, mime_type, size,
  community_id, uploaded_by, metadata, cultural_restrictions`;

/**
 * Registers a dialect-specific test on its dialect only. A skipped test would
 * fail the PostgreSQL gate, which cannot tell it from a suite that never ran.
 */
const itWhen =
  (applies: boolean) => (name: string, fn: () => Promise<void>) => {
    if (applies) it(name, fn);
  };

function sqliteBackend(sqlite: Sqlite.Database, db: Database): Backend {
  const insert = sqlite.prepare(
    `INSERT INTO files (${insertColumns}, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  );
  const select = sqlite.prepare(
    `SELECT metadata AS metadata_text,
            cultural_restrictions AS restrictions_text,
            CASE WHEN json_valid(metadata) THEN json_type(metadata) END AS metadata_kind,
            CASE WHEN json_valid(cultural_restrictions)
                 THEN json_type(cultural_restrictions) END AS restrictions_kind
       FROM files WHERE id = ?`
  );
  return {
    db,
    async stored(fileId) {
      const row = select.get(fileId) as
        | {
            metadata_text: string | null;
            restrictions_text: string | null;
            metadata_kind: string | null;
            restrictions_kind: string | null;
          }
        | undefined;
      if (!row) throw new Error(`no files row ${fileId}`);
      return {
        metadataText: row.metadata_text,
        restrictionsText: row.restrictions_text,
        metadataKind: row.metadata_kind,
        restrictionsKind: row.restrictions_kind,
      };
    },
    async insertRaw(row) {
      const id = randomUUID();
      const path = `legacy/${id}.png`;
      const now = Date.now();
      insert.run(
        id,
        path,
        path,
        path,
        `https://example.test/${path}`,
        'image/png',
        3,
        row.communityId,
        row.uploadedBy,
        row.metadataText,
        row.restrictionsText,
        now,
        now
      );
      return { id, path };
    },
  };
}

function postgresBackend(client: postgres.Sql, db: Database): Backend {
  // A jsonb string scalar whose text is `text` (what JSON.stringify() input
  // stored), or SQL NULL.
  const jsonString = (text: string | null) =>
    text === null ? null : client`to_jsonb(${text}::text)`;
  return {
    db,
    async stored(fileId) {
      const [row] = await client<
        {
          metadata_text: string | null;
          restrictions_text: string | null;
          metadata_kind: string | null;
          restrictions_kind: string | null;
        }[]
      >`
        SELECT metadata::text AS metadata_text,
               cultural_restrictions::text AS restrictions_text,
               jsonb_typeof(metadata) AS metadata_kind,
               jsonb_typeof(cultural_restrictions) AS restrictions_kind
          FROM files WHERE id = ${fileId}`;
      if (!row) throw new Error(`no files row ${fileId}`);
      return {
        metadataText: row.metadata_text,
        restrictionsText: row.restrictions_text,
        metadataKind: row.metadata_kind,
        restrictionsKind: row.restrictions_kind,
      };
    },
    async insertRaw(row) {
      const id = randomUUID();
      const path = `legacy/${id}.png`;
      await client`
        INSERT INTO files (${client.unsafe(insertColumns)}, is_active, created_at, updated_at)
        VALUES (${id}, ${path}, ${path}, ${path}, ${`https://example.test/${path}`},
                'image/png', 3, ${row.communityId}, ${row.uploadedBy},
                ${jsonString(row.metadataText)}, ${jsonString(row.restrictionsText)},
                true, now(), now())`;
      return { id, path };
    },
  };
}

const uploadConfig = (uploadDir: string): FileUploadConfig => ({
  uploadDir,
  maxFileSizes: {
    image: 1024 * 1024,
    audio: 1024 * 1024,
    video: 1024 * 1024,
  },
  allowedImageTypes: ['image/png'],
  allowedAudioTypes: [],
  allowedVideoTypes: [],
  enableMetadataExtraction: true,
  streamingThreshold: 5 * 1024 * 1024,
  enableAuditLogging: false,
});

function registerSuite(
  dialect: 'sqlite' | 'postgresql',
  openBackend: () => Promise<Backend>
) {
  const PNG_METADATA = { width: 3, height: 2, channels: 3 };
  let backend: Backend;
  let repository: FileRepository;
  let service: FileService;
  let png: Buffer;
  let uploadDir: string;
  const ids = { community: 0, uploader: 0, other: 0 };

  beforeAll(async () => {
    backend = await openBackend();
    repository = new FileRepository(backend.db);
    uploadDir = mkdtempSync(join(tmpdir(), 'tsapi-files-json-'));
    service = new FileService(uploadDir, uploadConfig(uploadDir), repository);
    png = await sharp({
      create: { width: 3, height: 2, channels: 3, background: '#ff0000' },
    })
      .png()
      .toBuffer();
    ids.community = (
      await new CommunityRepository(backend.db).create({
        name: 'Files JSON Community',
      })
    ).id;
    const users = new UserRepository(backend.db);
    ids.uploader = (
      await users.create({
        email: 'files-json-uploader@example.test',
        passwordHash: 'test-password-hash',
        firstName: 'Json',
        lastName: 'Uploader',
        communityId: ids.community,
      })
    ).id;
    ids.other = (
      await users.create({
        email: 'files-json-other@example.test',
        passwordHash: 'test-password-hash',
        firstName: 'Json',
        lastName: 'Other',
        communityId: ids.community,
      })
    ).id;
  });

  afterAll(() => {
    rmSync(uploadDir, { recursive: true, force: true });
  });

  /** Upload through the V1 service, the writer this slice changes. */
  const upload = async (culturalRestrictions?: CulturalRestrictions) => {
    const file = {
      filename: 'photo.png',
      mimetype: 'image/png',
      encoding: '7bit',
      fieldname: 'file',
      file: Readable.from([png]),
    } as unknown as MultipartFile;
    return service.uploadFile(file, {
      communityId: ids.community,
      uploadedBy: ids.uploader,
      culturalRestrictions,
    });
  };

  it('stores the JSON value itself: an object, never a JSON string', async () => {
    const uploaded = await upload();
    expect(uploaded.metadata).toEqual(PNG_METADATA);

    const stored = await backend.stored(uploaded.id);
    expect(stored.metadataKind).toBe('object');
    expect(JSON.parse(stored.metadataText!)).toEqual(PNG_METADATA);
    // Single-encoded: the SQLite text is the object's JSON, not a JSON
    // string of it (what a JSON.stringify() through this column would write).
    if (dialect === 'sqlite') {
      expect(stored.metadataText).toBe(JSON.stringify(PNG_METADATA));
    }
  });

  it('round-trips metadata and cultural restrictions through the service', async () => {
    const uploaded = await upload({});
    const read = await service.getFile(uploaded.id, ids.other, ids.community);
    expect(read.id).toBe(uploaded.id);
    expect(read.metadata).toEqual(PNG_METADATA);
    expect(read.culturalRestrictions).toEqual({});

    const listed = await service.listFiles(ids.community, ids.other);
    const row = listed.data.find((file) => file.id === uploaded.id);
    expect(row?.metadata).toEqual(PNG_METADATA);
    expect(row?.culturalRestrictions).toEqual({});

    // The repository hands back the same decoded values.
    const found = await repository.findById(uploaded.id, ids.community);
    expect(found?.metadata).toEqual(PNG_METADATA);
    expect(found?.culturalRestrictions).toEqual({});
  });

  it('stores a non-empty restriction as the object and keeps the file held', async () => {
    const restrictions: CulturalRestrictions = {
      ceremonialUse: true,
      accessLevel: 'family',
    };
    const uploaded = await upload(restrictions);
    expect(uploaded.culturalRestrictions).toEqual(restrictions);

    const stored = await backend.stored(uploaded.id);
    expect(stored.restrictionsKind).toBe('object');
    expect(JSON.parse(stored.restrictionsText!)).toEqual(restrictions);
    if (dialect === 'sqlite') {
      expect(stored.restrictionsText).toBe(JSON.stringify(restrictions));
    }

    // A legacy restriction has no implicit V2 audience (SPEC-V2 §11): the
    // uploader is refused like everyone else and list excludes the file.
    await expect(
      service.getFile(uploaded.id, ids.uploader, ids.community)
    ).rejects.toThrow('File not found');
    const listed = await service.listFiles(ids.community, ids.uploader);
    expect(listed.data.map((file) => file.id)).not.toContain(uploaded.id);
    const communityFiles = await repository.findByCommunity(ids.community, {});
    expect(communityFiles.data.map((file) => file.id)).not.toContain(
      uploaded.id
    );
  });

  it('decodes a row V1 wrote (a stored JSON string) and returns the objects', async () => {
    const legacyMetadata = {
      width: 640,
      height: 480,
      exif: { Make: 'A "quoted" make', Model: 'M-1' },
    };
    // V1 stored JSON.stringify(value): JSON text on SQLite, a jsonb string
    // scalar carrying that text on PostgreSQL.
    const legacy = await backend.insertRaw({
      communityId: ids.community,
      uploadedBy: ids.uploader,
      metadataText: JSON.stringify(legacyMetadata),
      restrictionsText: '{}',
    });
    const before = await backend.stored(legacy.id);
    if (dialect === 'postgresql') {
      expect(before.metadataKind).toBe('string');
    }

    // The repository returns the object for this shape on both backends:
    // Drizzle parses the SQLite text, and on PostgreSQL it parses a jsonb
    // string's text once more (PgJsonb.mapFromDriverValue).
    const found = await repository.findById(legacy.id, ids.community);
    expect(found?.metadata).toEqual(legacyMetadata);
    expect(found?.culturalRestrictions).toEqual({});

    const read = await service.getFile(legacy.id, ids.other, ids.community);
    expect(read.id).toBe(legacy.id);
    expect(read.metadata).toEqual(legacyMetadata);
    expect(read.culturalRestrictions).toEqual({});
    const listed = await service.listFiles(ids.community, ids.other);
    expect(listed.data.find((file) => file.id === legacy.id)).toMatchObject({
      metadata: legacyMetadata,
      culturalRestrictions: {},
    });
    // Reading never rewrites what is stored.
    expect(await backend.stored(legacy.id)).toEqual(before);
  });

  it('keeps a legacy non-empty restriction held, for the uploader too', async () => {
    const legacy = await backend.insertRaw({
      communityId: ids.community,
      uploadedBy: ids.uploader,
      metadataText: JSON.stringify({ width: 1, height: 1 }),
      restrictionsText: JSON.stringify({ elderOnly: true }),
    });
    for (const userId of [ids.uploader, ids.other]) {
      await expect(
        service.getFile(legacy.id, userId, ids.community)
      ).rejects.toThrow('File not found');
    }
    const listed = await service.listFiles(ids.community, ids.uploader);
    expect(listed.data.map((file) => file.id)).not.toContain(legacy.id);
    expect(
      await repository.validateFileAccess(
        [legacy.path],
        ids.other,
        ids.community
      )
    ).toMatchObject({ valid: false });
  });

  it('keeps a stored JSON null restriction held everywhere SQL NULL is unrestricted', async () => {
    // Regression (#192 review): the SQLite/D1 text 'null' decodes, through
    // the JSON-mode column, to the JS value null — the same value SQL NULL
    // gives. On PostgreSQL the legacy shape is a jsonb string scalar whose
    // text is 'null'. Both are a *stored* restriction value, not the
    // absence of one, so every gate that admits SQL NULL must hold it: the
    // file service, path validation, media resolution/deletion, staged
    // import verification, and the community list.
    const jsonNull = await backend.insertRaw({
      communityId: ids.community,
      uploadedBy: ids.uploader,
      metadataText: JSON.stringify({ width: 1, height: 1 }),
      restrictionsText: 'null',
    });
    const stored = await backend.stored(jsonNull.id);
    expect(stored.restrictionsKind).toBe(
      dialect === 'postgresql' ? 'string' : 'null'
    );
    if (dialect === 'sqlite') {
      expect(stored.restrictionsText).toBe('null');
    }

    for (const userId of [ids.uploader, ids.other]) {
      await expect(
        service.getFile(jsonNull.id, userId, ids.community)
      ).rejects.toThrow('File not found');
      expect(
        await repository.validateFileAccess(
          [jsonNull.path],
          userId,
          ids.community
        )
      ).toMatchObject({ valid: false });
    }
    const listed = await service.listFiles(ids.community, ids.uploader);
    expect(listed.data.map((file) => file.id)).not.toContain(jsonNull.id);
    expect(
      (await repository.findByCommunity(ids.community, {})).data.map(
        (file) => file.id
      )
    ).not.toContain(jsonNull.id);

    const staged = await new ImportsRepository(backend.db).findStagedFilesByIds(
      ids.community,
      [jsonNull.id]
    );
    expect(staged.get(jsonNull.id)?.hasStoredCulturalRestrictions).toBe(true);
    // Fetch-by-path carries the same SQL-level distinction.
    expect(
      (await repository.findByPath(jsonNull.path, ids.community))
        ?.hasStoredCulturalRestrictions
    ).toBe(true);

    const mediaWrites = new MediaWritesRepository(backend.db);
    const editorActor: FoundationUser = {
      id: ids.uploader,
      email: 'files-json-uploader@example.test',
      username: null,
      displayName: null,
      passwordHash: 'test-password-hash',
      role: 'editor',
      communityId: ids.community,
    };
    expect(
      await mediaWrites.deleteUnreferencedFile(jsonNull.id, editorActor)
    ).toMatchObject({ status: 'not_found' });
    // The held row is untouched by the refused deletion.
    expect((await backend.stored(jsonNull.id)).restrictionsText).toBe(
      stored.restrictionsText
    );

    // Control: a SQL NULL restriction is unrestricted on the same paths.
    const sqlNull = await backend.insertRaw({
      communityId: ids.community,
      uploadedBy: ids.uploader,
      metadataText: null,
      restrictionsText: null,
    });
    expect(
      (await service.getFile(sqlNull.id, ids.other, ids.community)).id
    ).toBe(sqlNull.id);
    expect(
      await repository.validateFileAccess(
        [sqlNull.path],
        ids.other,
        ids.community
      )
    ).toMatchObject({ valid: true });
    const stagedNull = await new ImportsRepository(
      backend.db
    ).findStagedFilesByIds(ids.community, [sqlNull.id]);
    expect(stagedNull.get(sqlNull.id)?.hasStoredCulturalRestrictions).toBe(
      false
    );
    expect(
      (await repository.findByPath(sqlNull.path, ids.community))
        ?.hasStoredCulturalRestrictions
    ).toBe(false);
    expect(
      await mediaWrites.deleteUnreferencedFile(sqlNull.id, editorActor)
    ).toMatchObject({ status: 'deleted' });
    expect(await repository.findById(sqlNull.id, ids.community)).toBeNull();

    // resolveAuthorizedMedia: a static-map reference makes an unrestricted
    // file resolvable, so the JSON-null row must be refused by the
    // restriction gate itself, not by the later association checks.
    const viewerActor: FoundationUser = {
      ...editorActor,
      id: ids.other,
      email: 'files-json-other@example.test',
      role: 'viewer',
    };
    const mapConfigs = tablesFor(backend.db).communityMapConfigs;
    const mapDb = backend.db as any;
    await mapDb.insert(mapConfigs).values({
      communityId: ids.community,
      staticMapFileId: jsonNull.id,
    });
    expect(
      await mediaWrites.resolveAuthorizedMedia(jsonNull.id, viewerActor)
    ).toBeNull();
    const resolvable = await backend.insertRaw({
      communityId: ids.community,
      uploadedBy: ids.uploader,
      metadataText: null,
      restrictionsText: null,
    });
    await mapDb
      .update(mapConfigs)
      .set({ staticMapFileId: resolvable.id })
      .where(eq(mapConfigs.communityId, ids.community));
    expect(
      (await mediaWrites.resolveAuthorizedMedia(resolvable.id, viewerActor))?.id
    ).toBe(resolvable.id);
  });

  it('fails closed on an array restriction in path validation', async () => {
    // An array is `typeof 'object'`, so path validation must reject it
    // explicitly instead of reading `elderOnly` off it as unrestricted.
    const legacy = await backend.insertRaw({
      communityId: ids.community,
      uploadedBy: ids.uploader,
      metadataText: null,
      restrictionsText: '[]',
    });
    await expect(
      service.getFile(legacy.id, ids.uploader, ids.community)
    ).rejects.toThrow('File not found');
    expect(
      await repository.validateFileAccess(
        [legacy.path],
        ids.uploader,
        ids.community
      )
    ).toMatchObject({ valid: false });
  });

  itWhen(dialect === 'sqlite')(
    'fails closed as File not found on SQLite text that is not JSON',
    async () => {
      for (const restrictionsText of ['not json', '']) {
        const corrupt = await backend.insertRaw({
          communityId: ids.community,
          uploadedBy: ids.uploader,
          metadataText: 'not json',
          restrictionsText,
        });
        // Greptile P1 (#192 review): the driver mapping must not throw on
        // text that is not JSON. The repository returns the row carrying
        // the raw strings, so the tolerant helper (not the driver) decides
        // what each gate does with them.
        const found = await repository.findById(corrupt.id, ids.community);
        expect(found?.metadata).toBe('not json');
        expect(found?.culturalRestrictions).toBe(restrictionsText);
        expect(
          (await repository.findByPath(corrupt.path, ids.community))?.metadata
        ).toBe('not json');
        await expect(
          service.getFile(corrupt.id, ids.uploader, ids.community)
        ).rejects.toThrow('File not found');
        expect(
          await repository.validateFileAccess(
            [corrupt.path],
            ids.uploader,
            ids.community
          )
        ).toMatchObject({ valid: false });
      }
    }
  );

  itWhen(dialect === 'sqlite')(
    'serves non-JSON metadata through the service and preserves raw evidence in the community export',
    async () => {
      // A corrupt restriction still fails closed (above), but a file whose
      // only corrupt column is metadata reads through the service without
      // a driver throw, and neither shape breaks the community export:
      // the raw text is the row's evidence and must survive into the
      // manifest verbatim.
      const metadataOnly = await backend.insertRaw({
        communityId: ids.community,
        uploadedBy: ids.uploader,
        metadataText: 'not json',
        restrictionsText: null,
      });
      const read = await service.getFile(
        metadataOnly.id,
        ids.other,
        ids.community
      );
      expect(read.id).toBe(metadataOnly.id);
      expect(read.metadata).toBe('not json');

      const bothCorrupt = await backend.insertRaw({
        communityId: ids.community,
        uploadedBy: ids.uploader,
        metadataText: 'not json',
        restrictionsText: 'not json',
      });
      const found = await repository.findById(bothCorrupt.id, ids.community);
      expect(found?.metadata).toBe('not json');
      expect(found?.culturalRestrictions).toBe('not json');
      await expect(
        service.getFile(bothCorrupt.id, ids.other, ids.community)
      ).rejects.toThrow('File not found');

      const snapshot = await new CommunityExportRepository(
        backend.db
      ).readCommunityExportSnapshot(ids.community);
      expect(snapshot).not.toBeNull();
      const verifiedFiles = snapshot!.files.map((file) => ({
        id: file.id,
        storageKey: file.storageKey,
        archivePath: `media/${file.id}`,
        byteSize: file.byteSize,
        checksum: '0'.repeat(64),
      }));
      const built = await buildCommunityExportManifest(
        snapshot!,
        verifiedFiles,
        {
          checksum: '0'.repeat(64),
          byteSize: 0,
          fileCount: verifiedFiles.length,
        }
      );
      const exported = built.manifest.files.find(
        (file) => file.id === bothCorrupt.id
      );
      expect(exported?.metadata).toBe('not json');
      expect(exported?.culturalRestrictions).toBe('not json');
      expect(built.jsonText).toContain('"not json"');
      const exportedMetadataOnly = built.manifest.files.find(
        (file) => file.id === metadataOnly.id
      );
      expect(exportedMetadataOnly?.metadata).toBe('not json');
      expect(exportedMetadataOnly?.culturalRestrictions).toBeNull();
    }
  );

  itWhen(dialect === 'sqlite')(
    'does not double-encode a pre-stringified string value on write',
    async () => {
      // Legacy code paths wrote JSON.stringify(value) through the typed
      // insert. The column's toDriver must store that string as-is (the
      // JSON text itself), not JSON.stringify it again into a JSON string.
      const legacyMetadata = { width: 9, height: 9 };
      const created = await repository.create({
        filename: 'legacy-string.png',
        originalName: 'legacy-string.png',
        path: `legacy-string/${randomUUID()}.png`,
        url: 'https://example.test/legacy-string.png',
        mimeType: 'image/png',
        size: 3,
        communityId: ids.community,
        uploadedBy: ids.uploader,
        metadata: JSON.stringify(legacyMetadata) as unknown as Record<
          string,
          unknown
        >,
        culturalRestrictions: JSON.stringify(
          {}
        ) as unknown as CulturalRestrictions,
        isActive: true,
      });
      const stored = await backend.stored(created.id);
      expect(stored.metadataText).toBe(JSON.stringify(legacyMetadata));
      expect(stored.metadataKind).toBe('object');
      expect(
        (await repository.findById(created.id, ids.community))?.metadata
      ).toEqual(legacyMetadata);
    }
  );

  itWhen(dialect === 'postgresql')(
    'fails closed on a PostgreSQL restriction whose text is not JSON',
    async () => {
      // Migration 0021 leaves such a value as stored; it must never read as
      // "no restriction".
      const corrupt = await backend.insertRaw({
        communityId: ids.community,
        uploadedBy: ids.uploader,
        metadataText: null,
        restrictionsText: 'not json',
      });
      expect((await backend.stored(corrupt.id)).restrictionsKind).toBe(
        'string'
      );
      for (const userId of [ids.uploader, ids.other]) {
        await expect(
          service.getFile(corrupt.id, userId, ids.community)
        ).rejects.toThrow('File not found');
      }
      expect(
        await repository.validateFileAccess(
          [corrupt.path],
          ids.uploader,
          ids.community
        )
      ).toMatchObject({ valid: false });
    }
  );

  itWhen(dialect === 'sqlite')(
    'decodes a JSON string stored in the SQLite text column',
    async () => {
      // The string a JSON.stringify() through this column would have written:
      // Drizzle parses one layer (the repository hands the service a string)
      // and the read path decodes the next.
      const legacyMetadata = { width: 320, height: 200 };
      const legacy = await backend.insertRaw({
        communityId: ids.community,
        uploadedBy: ids.uploader,
        metadataText: JSON.stringify(JSON.stringify(legacyMetadata)),
        restrictionsText: JSON.stringify('{}'),
      });
      expect((await backend.stored(legacy.id)).metadataKind).toBe('text');
      expect(
        (await repository.findById(legacy.id, ids.community))?.metadata
      ).toBe(JSON.stringify(legacyMetadata));

      const read = await service.getFile(legacy.id, ids.other, ids.community);
      expect(read.metadata).toEqual(legacyMetadata);
      expect(read.culturalRestrictions).toEqual({});
      // The SQL-level list gate admits the double-encoded empty object
      // too, as it does the PostgreSQL string-scalar form.
      const listed = await service.listFiles(ids.community, ids.other);
      expect(listed.data.find((file) => file.id === legacy.id)).toMatchObject({
        metadata: legacyMetadata,
        culturalRestrictions: {},
      });
    }
  );
}

describe('files JSON columns (#192 slice 2, SQLite)', () => {
  const sqlite = new Sqlite(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzleSqlite(sqlite) as unknown as Database;
  beforeAll(() => {
    migrateSqlite(db as never, { migrationsFolder: 'src/db/migrations' });
  });
  afterAll(() => sqlite.close());
  registerSuite('sqlite', async () => sqliteBackend(sqlite, db));
});

describe('files JSON columns (#192 slice 2, D1 driver)', () => {
  // The same sqlite-core schema drives drizzle-orm/d1 on Workers. Its
  // driver mapping parses result rows through the column's
  // mapFromDriverValue, so a non-JSON legacy text must survive there too:
  // the repository returns the raw string and the export snapshot (the
  // D1 `db.batch` path) carries it into the manifest evidence.
  it('returns raw non-JSON text through the D1 repository and export snapshot without throwing', async () => {
    const d1Sqlite = new Sqlite(':memory:');
    d1Sqlite.pragma('foreign_keys = ON');
    try {
      const seedDb = drizzleSqlite(d1Sqlite) as unknown as Database;
      migrateSqlite(seedDb as never, {
        migrationsFolder: 'src/db/migrations',
      });
      const communityId = (
        await new CommunityRepository(seedDb).create({
          name: 'Files JSON D1 Community',
        })
      ).id;
      const uploaderId = (
        await new UserRepository(seedDb).create({
          email: 'files-json-d1-uploader@example.test',
          passwordHash: 'test-password-hash',
          firstName: 'Json',
          lastName: 'D1',
          communityId,
        })
      ).id;
      const fileId = randomUUID();
      const path = `legacy/${fileId}.png`;
      const now = Date.now();
      d1Sqlite
        .prepare(
          `INSERT INTO files (${insertColumns}, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          fileId,
          path,
          path,
          path,
          `https://example.test/${path}`,
          'image/png',
          3,
          communityId,
          uploaderId,
          'not json',
          'not json',
          now,
          now
        );

      // A D1Database-shaped client over better-sqlite3, driven through the
      // real drizzle-orm/d1 driver (the harness in
      // tests/hono/media-attachments.test.ts).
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
          return d1Sqlite.transaction(() => stmts.map((s) => s._exec()))();
        },
      };
      const d1Db = drizzleD1(client as unknown as D1Database);

      const found = await new FileRepository(
        d1Db as unknown as Database
      ).findById(fileId, communityId);
      expect(found?.metadata).toBe('not json');
      expect(found?.culturalRestrictions).toBe('not json');

      const snapshot = await new CommunityExportRepository(
        d1Db
      ).readCommunityExportSnapshot(communityId);
      const exported = snapshot?.files.find((file) => file.id === fileId);
      expect(exported?.metadata).toBe('not json');
      expect(exported?.culturalRestrictions).toBe('not json');
    } finally {
      d1Sqlite.close();
    }
  });
});

describe.skipIf(pgDecision.status !== 'ready')(
  'files JSON columns (#192 slice 2, PostgreSQL)',
  () => {
    // A private database per suite run: other PG suites drop and recreate
    // the shared schema, so this suite must not touch it.
    const dbName = 'files_json_' + randomBytes(6).toString('hex');
    let admin: ReturnType<typeof createPostgresClient> | null = null;
    let client: ReturnType<typeof createPostgresClient> | null = null;
    let pgDb: Database | null = null;
    beforeAll(async () => {
      if (!pgUrl) throw new Error('PostgreSQL target is not ready');
      admin = createPostgresClient(pgUrl, {
        max: 1,
        onnotice: () => undefined,
      });
      await admin.unsafe('CREATE DATABASE "' + dbName + '"');
      const target = new URL(pgUrl);
      target.pathname = '/' + dbName;
      client = createPostgresClient(target.toString(), {
        max: 5,
        onnotice: () => undefined,
      });
      pgDb = drizzlePostgres(client) as unknown as Database;
      await migratePostgres(pgDb as never, {
        migrationsFolder: 'src/db/migrations/postgres',
      });
    });
    afterAll(async () => {
      await client?.end();
      if (admin) {
        await admin.unsafe(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '" +
            dbName +
            "' AND pid <> pg_backend_pid()"
        );
        await admin.unsafe('DROP DATABASE IF EXISTS "' + dbName + '"');
        await admin.end();
      }
    });
    registerSuite('postgresql', async () => {
      if (!client || !pgDb) throw new Error('PostgreSQL suite did not open');
      return postgresBackend(client, pgDb);
    });
  }
);
