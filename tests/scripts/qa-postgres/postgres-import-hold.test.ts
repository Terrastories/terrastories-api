/**
 * #282: a preview and an attach race for one staged upload on PostgreSQL.
 *
 * PostgreSQL is the only backend where the two can reach the upload's row at
 * the same time through row locks: SQLite serializes writers and D1 runs one
 * batch per request. Two previews race for the hold itself; an attach races
 * the hold from the other side, reading the upload as active staging before
 * the preview's transaction takes the row lock. Whichever transaction gets
 * the `files` row first must win: the loser rolls back everything it wrote
 * and leaves the upload held by exactly one preview, attached to nothing.
 *
 * #326: the same row lock, the other way round. A preview may also name an
 * upload by UUID in a media cell without listing it, and nothing holds the
 * upload until the manifest is written. The unreferenced-file sweep may
 * reach the row before the preview's transaction does — the preview is then
 * refused, having persisted nothing — or after it has locked the row, in
 * which case the sweep waits and, once the manifest is committed, keeps the
 * upload.
 *
 * SPEC-V2 A.4: a speaker withdrawal in flight when an import commits. The
 * commit waits for it on the community's speaker consent lock and is refused,
 * instead of recreating the speaker as an active one.
 *
 * Gated like the persona wrappers: it resets the shared test database, so it
 * runs only under `npm run qa:personas:postgres` against a ready target.
 */
import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  decidePostgresPersonaQa,
  openPersonaQaDatabase,
} from '../../../scripts/qa/qa-database.js';
import { drizzle } from 'drizzle-orm/postgres-js';
import { tablesFor } from '../../../src/db/dialect.js';
import { createPostgresClient } from '../../../src/db/index.js';
import { createHonoApp } from '../../../src/hono-app.js';
import { CommunityWritesRepository } from '../../../src/repositories/community-writes.repository.js';
import { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';
import { ImportsRepository } from '../../../src/repositories/imports.repository.js';
import { MediaWritesRepository } from '../../../src/repositories/media-writes.repository.js';
import { MediaCleanupCoordinator } from '../../../src/services/media-cleanup.service.js';
import type { FoundationStorage } from '../../../src/services/hono-foundation.service.js';
import { deriveUserIdentityColumns } from '../../../src/shared/utils/derived-columns.js';
import { ImportManifestDetailResponseSchema } from '../../../src/shared/schemas/imports.js';
import { MediaUploadResponseSchema } from '../../../src/shared/schemas/media-v2.js';
import { assertPutSha256, rawUploadRequest } from '../../helpers/raw-upload.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from '../../hono/auth-test-utils.js';

// Module scope: resolve before any hook could rewrite the environment, so the
// wrapper always reports what the operator actually configured.
const decision = decidePostgresPersonaQa(
  process.env.QA_PERSONAS_POSTGRES,
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

const API_ORIGIN = 'https://api.example.test';
const CLIENT_ORIGIN = 'https://app.example.test';
const APP_NOW = new Date('2026-06-15T12:00:00.000Z');
const DERIVED_KEY = makeDerivedKey();
const NOT_FOUND = { error: 'Not found' };

/** #326: a media cell names an upload that was reclaimed before the preview kept it. */
const NAMED_FILE_UNAVAILABLE = {
  error:
    'A media file referenced in the CSV is no longer available. Upload it again and start a new preview.',
  code: 'import_referenced_media_unavailable',
};

/** Past every upload's age: a sweep under it considers retention only. */
const SWEEP_OLDER_THAN = new Date('2030-01-01T00:00:00.000Z');

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

/**
 * In-memory bytes with a hook after each source CSV is stored: that put is
 * the last write before a preview's transaction, so the hook is where two
 * previews can be held until both have resolved their uploads.
 */
function createRacingMemoryStorage(onSourceCsvStored: () => Promise<void>): {
  store: Map<string, Uint8Array>;
  storage: FoundationStorage;
} {
  const store = new Map<string, Uint8Array>();
  const storage: FoundationStorage = {
    async read(storageKey, range) {
      const bytes = store.get(storageKey);
      if (!bytes) return null;
      return {
        size: bytes.byteLength,
        body: range ? bytes.subarray(range.start, range.end + 1) : bytes,
      };
    },
    async put(storageKey, body, opts) {
      const bytes =
        body instanceof Uint8Array
          ? body
          : await new Response(body)
              .arrayBuffer()
              .then((buffer) => new Uint8Array(buffer));
      assertPutSha256(bytes, opts?.sha256);
      store.set(storageKey, bytes);
      if (storageKey.includes('/imports/')) await onSourceCsvStored();
      return { size: bytes.byteLength };
    },
    async delete(storageKey) {
      store.delete(storageKey);
    },
  };
  return { store, storage };
}

type App = ReturnType<typeof createHonoApp>;

/** `POST /v2/imports/preview` with one place that references `stagedId`. */
function postPreview(
  app: App,
  cookie: string,
  csvFilename: string,
  placeName: string,
  stagedId: string
): Promise<Response> {
  const boundary = `pg-staged-${Math.random().toString(16).slice(2)}`;
  const enc = new TextEncoder();
  const body = new Uint8Array(
    Buffer.concat([
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nplaces\r\n`
      ),
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="mediaFileIds"\r\n\r\n${JSON.stringify(
          [stagedId]
        )}\r\n`
      ),
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${csvFilename}"\r\nContent-Type: text/csv\r\n\r\n`
      ),
      enc.encode(`name,photo\n${placeName},${stagedId}\n`),
      enc.encode(`\r\n--${boundary}--\r\n`),
    ])
  );
  return app.request(`${API_ORIGIN}/v2/imports/preview`, {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      origin: CLIENT_ORIGIN,
      cookie,
    },
    body,
  });
}

/** `POST /v2/attachments`: `fileId` becomes the photo of place `placeId`. */
async function postAttach(
  app: App,
  cookie: string,
  placeId: number,
  fileId: string
): Promise<Response> {
  return app.request(`${API_ORIGIN}/v2/attachments`, {
    method: 'POST',
    headers: {
      cookie,
      origin: CLIENT_ORIGIN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      fileId,
      ownerType: 'place',
      ownerId: placeId,
      role: 'place_photo',
    }),
  });
}

/**
 * `POST /v2/imports/preview` with one place whose photo cell names `fileId`
 * by UUID, without the preview listing the upload in `mediaFileIds` (#326):
 * the preview keeps the upload through its normalized rows alone.
 */
function postNamedPreview(
  app: App,
  cookie: string,
  csvFilename: string,
  placeName: string,
  fileId: string
): Promise<Response> {
  const boundary = `pg-named-${Math.random().toString(16).slice(2)}`;
  const enc = new TextEncoder();
  const body = new Uint8Array(
    Buffer.concat([
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nplaces\r\n`
      ),
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${csvFilename}"\r\nContent-Type: text/csv\r\n\r\n`
      ),
      enc.encode(`name,photo\n${placeName},${fileId}\n`),
      enc.encode(`\r\n--${boundary}--\r\n`),
    ])
  );
  return app.request(`${API_ORIGIN}/v2/imports/preview`, {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      origin: CLIENT_ORIGIN,
      cookie,
    },
    body,
  });
}

/**
 * A fresh database with one community, its editor and the editor's own
 * unattached upload, and an app over it: the upload a CSV media cell may
 * name by UUID. The caller closes `qa`.
 */
async function openNamedUploadScene(description: string) {
  const qa = await openPersonaQaDatabase();
  const db = qa.db;
  const tables = tablesFor(db);
  const [community] = await db
    .insert(tables.communities)
    .values({
      name: 'PG Named Import',
      description,
      slug: `pg-named-import-${Date.now()}`,
      publicStories: false,
      locale: 'en',
      isActive: true,
      createdAt: APP_NOW,
      updatedAt: APP_NOW,
    })
    .returning({ id: tables.communities.id, slug: tables.communities.slug });
  const email = 'pg-named-editor@example.test';
  const username = 'pg_named_editor';
  await db.insert(tables.users).values({
    email,
    username,
    displayName: 'PG Named',
    ...deriveUserIdentityColumns({ email, username }),
    ...(await argon2Seed(DERIVED_KEY)),
    firstName: 'PG',
    lastName: 'Named',
    role: 'editor',
    communityId: community!.id,
    isActive: true,
  });
  const mem = createRacingMemoryStorage(async () => undefined);
  const app = createHonoApp({
    repository: new HonoFoundationRepository(db),
    storage: mem.storage,
    mediaCleanup: new MediaCleanupCoordinator(db, mem.storage, {
      now: () => APP_NOW,
    }),
    publicOrigin: API_ORIGIN,
    corsOrigins: [CLIENT_ORIGIN],
    secureCookies: false,
    serverSecret: makeServerSecret(),
    now: () => APP_NOW,
  });
  const login = await app.request(`${API_ORIGIN}/v2/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identifier: email,
      communitySlug: community!.slug,
      derivedKey: DERIVED_KEY,
    }),
  });
  expect(login.status).toBe(200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

  const upload = rawUploadRequest({
    filename: 'named-pic.png',
    contentType: 'image/png',
    bytes: PNG_BYTES,
  });
  const staged = await app.request(`${API_ORIGIN}/v2/media${upload.search}`, {
    method: 'POST',
    headers: { ...upload.headers, cookie, origin: CLIENT_ORIGIN },
    body: upload.body,
  });
  expect(staged.status).toBe(201);
  const namedId = MediaUploadResponseSchema.parse(await staged.json()).data.id;

  /** The unreferenced-file sweep over the same database and bytes. */
  const sweep = (fileIds: string[]) =>
    new MediaCleanupCoordinator(db, mem.storage, {
      now: () => APP_NOW,
    }).sweepUnreferencedFiles({ fileIds, olderThan: SWEEP_OLDER_THAN });

  return { qa, db, tables, app, store: mem.store, cookie, namedId, sweep };
}

describe(
  decision.run
    ? 'Import preview holds a staged upload for exactly one preview (PostgreSQL)'
    : `Import preview holds a staged upload for exactly one preview (PostgreSQL) — skipped: ${decision.reason}`,
  () => {
    // A run whose target is not ready fails closed instead of skipping green.
    it.skipIf(!decision.run)(
      'lets exactly one of two concurrent previews hold the same staged upload',
      async () => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
          );
        // Resets and re-migrates the shared test database, like the persona
        // wrappers.
        const qa = await openPersonaQaDatabase();
        try {
          const db = qa.db;
          const tables = tablesFor(db);
          const [community] = await db
            .insert(tables.communities)
            .values({
              name: 'PG Staged Import',
              description: 'Import staged-media hold race',
              slug: `pg-staged-import-${Date.now()}`,
              publicStories: false,
              locale: 'en',
              isActive: true,
              createdAt: APP_NOW,
              updatedAt: APP_NOW,
            })
            .returning({
              id: tables.communities.id,
              slug: tables.communities.slug,
            });
          const email = 'pg-staged-editor@example.test';
          const username = 'pg_staged_editor';
          await db.insert(tables.users).values({
            email,
            username,
            displayName: 'PG Staged',
            ...deriveUserIdentityColumns({ email, username }),
            ...(await argon2Seed(DERIVED_KEY)),
            firstName: 'PG',
            lastName: 'Staged',
            role: 'editor',
            communityId: community.id,
            isActive: true,
          });

          let arrived = 0;
          let release!: () => void;
          const bothStored = new Promise<void>((resolve) => {
            release = resolve;
          });
          let racing = false;
          const { store, storage } = createRacingMemoryStorage(async () => {
            if (!racing) return;
            arrived += 1;
            if (arrived >= 2) {
              racing = false;
              release();
            } else {
              await bothStored;
            }
          });
          const app = createHonoApp({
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

          const login = await app.request(`${API_ORIGIN}/v2/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              identifier: email,
              communitySlug: community.slug,
              derivedKey: DERIVED_KEY,
            }),
          });
          expect(login.status).toBe(200);
          const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

          const upload = rawUploadRequest({
            filename: 'contested-pic.png',
            contentType: 'image/png',
            bytes: PNG_BYTES,
          });
          const staged = await app.request(
            `${API_ORIGIN}/v2/media${upload.search}`,
            {
              method: 'POST',
              headers: { ...upload.headers, cookie, origin: CLIENT_ORIGIN },
              body: upload.body,
            }
          );
          expect(staged.status).toBe(201);
          const contestedId = MediaUploadResponseSchema.parse(
            await staged.json()
          ).data.id;
          const keysWithUpload = store.size;

          racing = true;
          const [raceA, raceB] = await Promise.all([
            postPreview(app, cookie, 'race-a.csv', 'Race Place A', contestedId),
            postPreview(app, cookie, 'race-b.csv', 'Race Place B', contestedId),
          ]);
          const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
          expect(statuses).toEqual([201, 404]);
          const loser = raceA.status === 404 ? raceA : raceB;
          const winner = raceA.status === 201 ? raceA : raceB;
          expect(await loser.json()).toEqual(NOT_FOUND);
          expect(
            ImportManifestDetailResponseSchema.parse(await winner.json()).data
              .stagedMediaCount
          ).toBe(1);

          const manifests = await db
            .select({
              status: tables.importManifests.status,
              stagedFileIds: tables.importManifests.stagedFileIds,
            })
            .from(tables.importManifests);
          expect(manifests).toHaveLength(1);
          expect(manifests[0]?.status).toBe('previewed');
          const stagedIds: unknown = manifests[0]?.stagedFileIds;
          expect(
            typeof stagedIds === 'string' ? JSON.parse(stagedIds) : stagedIds
          ).toEqual([contestedId]);

          const previewAudits = await db
            .select({ id: tables.auditEntries.id })
            .from(tables.auditEntries)
            .where(eq(tables.auditEntries.action, 'import.preview'));
          expect(previewAudits).toHaveLength(1);

          // The loser's source CSV row was rolled back: the upload and the
          // winner's CSV are the only file rows, and its bytes were deleted.
          const fileRows = await db
            .select({
              id: tables.files.id,
              isActive: tables.files.isActive,
              path: tables.files.path,
            })
            .from(tables.files);
          expect(fileRows).toHaveLength(2);
          expect(fileRows.find((row) => row.id === contestedId)?.isActive).toBe(
            false
          );
          expect(
            fileRows.filter((row) => row.path.includes('/imports/'))
          ).toHaveLength(1);
          expect(store.size).toBe(keysWithUpload + 1);
        } finally {
          await qa.close();
        }
      },
      // Same generous bound as the persona wrappers: the race is bounded by
      // the advisory lock, not by the network.
      120000
    );

    // The attach reads the upload as active staging first and takes the row
    // lock afterwards, so a preview's hold can commit in between. The attach
    // is held exactly there: after its read, before its lock. Nothing it does
    // reaches storage, so the read itself is wrapped instead of a storage put.
    it.skipIf(!decision.run)(
      'refuses an attach that resolved a staged upload before a preview held it',
      async () => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
          );
        type ResolveAttachable = (
          executor: unknown,
          fileId: string,
          communityId: number | null
        ) => Promise<unknown>;
        const resolvers = MediaWritesRepository.prototype as unknown as {
          resolveAttachableFile: ResolveAttachable;
        };
        const resolveAttachable = resolvers.resolveAttachableFile;
        let contestedId = '';
        let paused = false;
        let resume!: () => void;
        let hasRead!: () => void;
        const beforeTheLock = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const afterTheRead = new Promise<void>((resolve) => {
          hasRead = resolve;
        });
        // Fires once, for the contested upload; the preview never reads it.
        const readSpy = vi
          .spyOn(resolvers, 'resolveAttachableFile')
          .mockImplementation(async function (
            this: unknown,
            executor: unknown,
            fileId: string,
            communityId: number | null
          ) {
            const file = await resolveAttachable.call(
              this,
              executor,
              fileId,
              communityId
            );
            if (fileId === contestedId && !paused) {
              paused = true;
              hasRead();
              await beforeTheLock;
            }
            return file;
          });
        const qa = await openPersonaQaDatabase();
        let attach: Promise<Response> | undefined;
        try {
          const db = qa.db;
          const tables = tablesFor(db);
          const [community] = await db
            .insert(tables.communities)
            .values({
              name: 'PG Staged Import',
              description: 'Import staged-media hold against an attach',
              slug: `pg-staged-attach-${Date.now()}`,
              publicStories: false,
              locale: 'en',
              isActive: true,
              createdAt: APP_NOW,
              updatedAt: APP_NOW,
            })
            .returning({
              id: tables.communities.id,
              slug: tables.communities.slug,
            });
          const email = 'pg-staged-editor@example.test';
          const username = 'pg_staged_editor';
          await db.insert(tables.users).values({
            email,
            username,
            displayName: 'PG Staged',
            ...deriveUserIdentityColumns({ email, username }),
            ...(await argon2Seed(DERIVED_KEY)),
            firstName: 'PG',
            lastName: 'Staged',
            role: 'editor',
            communityId: community!.id,
            isActive: true,
          });
          const [place] = await db
            .insert(tables.places)
            .values({
              name: 'PG Attach Owner',
              communityId: community!.id,
              isRestricted: false,
              createdAt: APP_NOW,
              updatedAt: APP_NOW,
            })
            .returning({ id: tables.places.id });

          const mem = createRacingMemoryStorage(async () => undefined);
          const app = createHonoApp({
            repository: new HonoFoundationRepository(db),
            storage: mem.storage,
            mediaCleanup: new MediaCleanupCoordinator(db, mem.storage, {
              now: () => APP_NOW,
            }),
            publicOrigin: API_ORIGIN,
            corsOrigins: [CLIENT_ORIGIN],
            secureCookies: false,
            serverSecret: makeServerSecret(),
            now: () => APP_NOW,
          });

          const login = await app.request(`${API_ORIGIN}/v2/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              identifier: email,
              communitySlug: community!.slug,
              derivedKey: DERIVED_KEY,
            }),
          });
          expect(login.status).toBe(200);
          const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;

          const upload = rawUploadRequest({
            filename: 'contested-pic.png',
            contentType: 'image/png',
            bytes: PNG_BYTES,
          });
          const staged = await app.request(
            `${API_ORIGIN}/v2/media${upload.search}`,
            {
              method: 'POST',
              headers: { ...upload.headers, cookie, origin: CLIENT_ORIGIN },
              body: upload.body,
            }
          );
          expect(staged.status).toBe(201);
          contestedId = MediaUploadResponseSchema.parse(await staged.json())
            .data.id;

          const pending = postAttach(app, cookie, place!.id, contestedId);
          attach = pending;
          // The attach has resolved the upload as active staging and is now
          // waiting, transaction open, for its row lock. An attach that never
          // gets there fails at once instead of timing out.
          await Promise.race([
            afterTheRead,
            new Promise<never>((_, reject) => {
              pending.then(
                (response) =>
                  reject(
                    new Error(
                      `the attach finished with ${response.status} before its row lock`
                    )
                  ),
                () => undefined
              );
            }),
          ]);

          // The preview's hold takes and releases the row lock meanwhile.
          const preview = await postPreview(
            app,
            cookie,
            'hold-first.csv',
            'Hold First Place',
            contestedId
          );
          expect(preview.status).toBe(201);
          resume();

          const response = await pending;
          expect(paused).toBe(true);
          expect(response.status).toBe(404);
          expect(await response.json()).toEqual(NOT_FOUND);

          // Nothing was attached to the upload ...
          const relations = await db
            .select({ id: tables.attachments.id })
            .from(tables.attachments)
            .where(eq(tables.attachments.fileId, contestedId));
          expect(relations).toEqual([]);
          // ... which the preview alone holds ...
          const [contested] = await db
            .select({ isActive: tables.files.isActive })
            .from(tables.files)
            .where(eq(tables.files.id, contestedId));
          expect(contested?.isActive).toBe(false);
          const manifests = await db
            .select({
              status: tables.importManifests.status,
              stagedFileIds: tables.importManifests.stagedFileIds,
            })
            .from(tables.importManifests);
          expect(manifests).toHaveLength(1);
          expect(manifests[0]?.status).toBe('previewed');
          const stagedIds: unknown = manifests[0]?.stagedFileIds;
          expect(
            typeof stagedIds === 'string' ? JSON.parse(stagedIds) : stagedIds
          ).toEqual([contestedId]);
          // ... and the refused attach is recorded as denied, never as a success.
          const attachAudits = await db
            .select({ outcome: tables.auditEntries.outcome })
            .from(tables.auditEntries)
            .where(eq(tables.auditEntries.action, 'attachment.create'));
          expect(attachAudits).toEqual([{ outcome: 'denied' }]);
        } finally {
          // Never leave the paused transaction open behind a failed assertion.
          resume();
          readSpy.mockRestore();
          await attach?.catch(() => undefined);
          await qa.close();
        }
      },
      120000
    );

    // #326, sweep first. The preview resolved the upload as active staging and
    // authorizes it in this read; the unreferenced-file sweep takes the
    // upload in between, before the preview's transaction. The lock the
    // preview takes on the row then finds nothing, and the preview must be
    // refused with nothing persisted.
    it.skipIf(!decision.run)(
      'refuses a preview that named an upload the unreferenced-file sweep reclaimed before its transaction (#326)',
      async () => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
          );
        const scene = await openNamedUploadScene(
          'Import preview against the unreferenced-file sweep'
        );
        const { qa, db, tables } = scene;
        const authorizeReuse =
          MediaWritesRepository.prototype.authorizeAttachReuse;
        let swept: Promise<{ deletedCount: number; failedCount: number }>;
        const readSpy = vi
          .spyOn(MediaWritesRepository.prototype, 'authorizeAttachReuse')
          .mockImplementation(async function (
            this: MediaWritesRepository,
            input
          ) {
            const verdict = await authorizeReuse.call(this, input);
            // Fires once, for the named upload: this is the preview's last
            // read of it.
            if (input.file.id === scene.namedId && !swept) {
              swept = scene.sweep([scene.namedId]);
              await swept;
            }
            return verdict;
          });
        try {
          const keysWithUpload = scene.store.size;
          const preview = await postNamedPreview(
            scene.app,
            scene.cookie,
            'swept.csv',
            'Swept Place',
            scene.namedId
          );

          // The sweep did take the upload, row and bytes: nothing held it yet.
          expect(await swept!).toEqual({ deletedCount: 1, failedCount: 0 });
          expect(scene.store.size).toBe(0);

          // The preview was refused and told to upload the file again ...
          expect(preview.status).toBe(409);
          expect(await preview.json()).toEqual(NAMED_FILE_UNAVAILABLE);

          // ... and nothing of it was persisted: no source CSV row, no
          // manifest, no audit entry, and no bytes.
          expect(
            await db.select({ id: tables.files.id }).from(tables.files)
          ).toEqual([]);
          expect(
            await db
              .select({ id: tables.importManifests.id })
              .from(tables.importManifests)
          ).toEqual([]);
          expect(
            await db
              .select({ id: tables.auditEntries.id })
              .from(tables.auditEntries)
              .where(eq(tables.auditEntries.action, 'import.preview'))
          ).toEqual([]);
          expect(scene.store.size).toBe(keysWithUpload - 1);
        } finally {
          readSpy.mockRestore();
          await qa.close();
        }
      },
      120000
    );

    // #326, preview first. The preview's transaction has locked the upload's
    // row and re-checks the upload under that lock, before it writes the
    // manifest: that re-check is the only read of the upload made with a
    // transaction executor. The preview is held exactly there, after its lock
    // and before its write, while the sweep reaches the same row. The sweep
    // must wait on the lock and, once the manifest is committed, see it and
    // keep the upload.
    it.skipIf(!decision.run)(
      'keeps an upload a preview names by UUID when the sweep reaches its row while the preview holds it (#326)',
      async () => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
          );
        const scene = await openNamedUploadScene(
          'Import preview holding an upload against the unreferenced-file sweep'
        );
        const { qa, db, tables } = scene;
        const recheck = ImportsRepository.prototype.findCommunityFilesByIds;
        let paused = false;
        let resume!: () => void;
        let hasLocked!: () => void;
        const beforeTheWrite = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const afterTheLock = new Promise<void>((resolve) => {
          hasLocked = resolve;
        });
        // Fires once, inside the preview's transaction.
        const recheckSpy = vi
          .spyOn(ImportsRepository.prototype, 'findCommunityFilesByIds')
          .mockImplementation(async function (
            this: ImportsRepository,
            communityId: number,
            fileIds: ReadonlyArray<string>,
            executor?: unknown
          ) {
            const found = await recheck.call(
              this,
              communityId,
              fileIds,
              executor
            );
            if (executor && !paused) {
              paused = true;
              hasLocked();
              await beforeTheWrite;
            }
            return found;
          });
        let pending: Promise<Response> | undefined;
        let sweeping:
          Promise<{ deletedCount: number; failedCount: number }> | undefined;
        try {
          // The scene before the preview: the upload's bytes are the only
          // stored object. The baseline is taken here, before the preview
          // stores anything, and the row is read now rather than during the
          // pause: the pool has two connections, which the paused preview and
          // the sweep waiting on it then take both.
          const [upload] = await db
            .select({ path: tables.files.path })
            .from(tables.files)
            .where(eq(tables.files.id, scene.namedId));
          const uploadPath = upload!.path;
          const keysWithUpload = scene.store.size;
          expect(scene.store.has(uploadPath)).toBe(true);

          pending = postNamedPreview(
            scene.app,
            scene.cookie,
            'locked.csv',
            'Locked Place',
            scene.namedId
          );
          // The preview holds the row and is waiting, transaction open, before
          // its write. A preview that never gets there fails at once instead
          // of timing out.
          await Promise.race([
            afterTheLock,
            new Promise<never>((_, reject) => {
              pending!.then(
                (response) =>
                  reject(
                    new Error(
                      `the preview finished with ${response.status} before its write`
                    )
                  ),
                () => undefined
              );
            }),
          ]);
          // The service stores a preview's source CSV before its transaction
          // opens, so the paused preview has already added that one object.
          expect(
            [...scene.store.keys()].filter((key) => key.includes('/imports/'))
          ).toHaveLength(1);
          expect(scene.store.size).toBe(keysWithUpload + 1);

          // The sweep reaches the upload meanwhile. It must not finish while
          // the preview holds the row.
          let settled = false;
          sweeping = scene.sweep([scene.namedId]).then((result) => {
            settled = true;
            return result;
          });
          await new Promise((resolve) => setTimeout(resolve, 750));
          expect(settled).toBe(false);
          // Waiting on the lock, it has deleted no bytes: the upload is still
          // stored, next to the source CSV.
          expect(scene.store.size).toBe(keysWithUpload + 1);
          expect(scene.store.has(uploadPath)).toBe(true);

          resume();
          const preview = await pending;
          expect(paused).toBe(true);
          expect(preview.status).toBe(201);

          // The sweep waited for the lock, and once the manifest was committed
          // it found the upload named and kept it, row and bytes.
          expect(await sweeping).toEqual({ deletedCount: 0, failedCount: 0 });
          const [named] = await db
            .select({ isActive: tables.files.isActive })
            .from(tables.files)
            .where(eq(tables.files.id, scene.namedId));
          expect(named?.isActive).toBe(true);
          // A successful preview persists its source CSV and sweeps nothing,
          // so the count is exactly what it was at the pause.
          expect(scene.store.size).toBe(keysWithUpload + 1);
          expect(scene.store.has(uploadPath)).toBe(true);
          const detail = ImportManifestDetailResponseSchema.parse(
            await preview.json()
          ).data;
          expect(detail.stagedMediaCount).toBe(0);
          expect(detail.mediaSummary.existingReferencedCount).toBe(1);
          const [manifest] = await db
            .select({
              status: tables.importManifests.status,
              stagedFileIds: tables.importManifests.stagedFileIds,
              normalizedRows: tables.importManifests.normalizedRows,
            })
            .from(tables.importManifests)
            .where(eq(tables.importManifests.id, detail.id));
          expect(manifest?.status).toBe('previewed');
          expect(JSON.stringify(manifest?.normalizedRows)).toContain(
            scene.namedId
          );

          // Positive control: once the preview is discarded its hold ends, and
          // the next sweep takes the upload with its bytes.
          const discarded = await scene.app.request(
            `${API_ORIGIN}/v2/imports/${detail.id}`,
            {
              method: 'DELETE',
              headers: { cookie: scene.cookie, origin: CLIENT_ORIGIN },
            }
          );
          expect(discarded.status).toBe(200);
          expect(await scene.sweep([scene.namedId])).toEqual({
            deletedCount: 1,
            failedCount: 0,
          });
          expect(
            await db
              .select({ id: tables.files.id })
              .from(tables.files)
              .where(eq(tables.files.id, scene.namedId))
          ).toEqual([]);
          expect(scene.store.has(uploadPath)).toBe(false);
        } finally {
          // Never leave the paused transaction or the waiting sweep behind.
          resume();
          recheckSpy.mockRestore();
          await pending?.catch(() => undefined);
          await sweeping?.catch(() => undefined);
          await qa.close();
        }
      },
      120000
    );

    it.skipIf(!decision.run).each([
      [
        'a speaker withdrawal',
        { name: 'Late Speaker', isActive: true },
        { status: 'inactive' },
      ],
      [
        'the rename of a withdrawn speaker',
        { name: 'Former Name', isActive: false },
        { name: 'Late Speaker' },
      ],
    ] as const)(
      'makes an import commit wait for %s in flight and refuses it',
      async (_label, stored, change) => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
          );
        const scene = await openNamedUploadScene('Speaker consent race');
        const { app, cookie, db, qa, tables } = scene;
        // The scene's pool has two connections, which the change and the
        // commit need: hold the row and read the locks from outside it.
        const sideClient = createPostgresClient(decision.target.url, {
          max: 2,
          onnotice: () => undefined,
        });
        const side = drizzle(sideClient);
        const pending: Array<Promise<unknown>> = [];
        let release: () => void = () => undefined;
        try {
          const [editor] = await db
            .select({
              id: tables.users.id,
              communityId: tables.users.communityId,
            })
            .from(tables.users)
            .where(eq(tables.users.email, 'pg-named-editor@example.test'));
          const form = new FormData();
          form.set('kind', 'speakers');
          form.set(
            'file',
            new File(['name\nlate speaker\n'], 'late.csv', { type: 'text/csv' })
          );
          const preview = await app.request(
            `${API_ORIGIN}/v2/imports/preview`,
            {
              method: 'POST',
              headers: { cookie, origin: CLIENT_ORIGIN },
              body: form,
            }
          );
          expect(preview.status).toBe(201);
          const { id } = ImportManifestDetailResponseSchema.parse(
            await preview.json()
          ).data;
          const [speaker] = await db
            .insert(tables.speakers)
            .values({
              ...stored,
              communityId: editor.communityId,
            })
            .returning({ id: tables.speakers.id });

          // Hold the speaker row, so the change stops after it has taken
          // the consent lock and before it changes anything.
          const released = new Promise<void>((resolve) => {
            release = resolve;
          });
          let held!: () => void;
          const holding = new Promise<void>((resolve) => {
            held = resolve;
          });
          pending.push(
            side.transaction(async (tx) => {
              await tx.execute(
                sql`select id from speakers where id = ${speaker.id} for update`
              );
              held();
              await released;
            })
          );
          await holding;
          const waiting = async (advisory: boolean) => {
            const rows = await side.execute(
              sql`select 1 from pg_locks where not granted and (locktype = 'advisory') = ${advisory}`
            );
            return rows.length;
          };
          const changing = new CommunityWritesRepository(db).updateSpeaker(
            editor.communityId,
            editor.id,
            speaker.id,
            change
          );
          pending.push(changing);
          await vi.waitFor(
            async () => expect(await waiting(false)).toBeGreaterThan(0),
            { timeout: 20_000 }
          );

          let settled = false;
          const commit = app
            .request(`${API_ORIGIN}/v2/imports/${id}/commit`, {
              method: 'POST',
              headers: { cookie, origin: CLIENT_ORIGIN },
            })
            .then((response) => {
              settled = true;
              return response;
            });
          pending.push(commit);
          await vi.waitFor(
            async () => {
              expect(settled, 'the commit did not wait').toBe(false);
              expect(await waiting(true)).toBe(1);
            },
            { timeout: 20_000 }
          );

          release();
          expect(await changing).toBe(true);
          expect((await commit).status).toBe(409);
          expect(
            await db
              .select({
                name: tables.speakers.name,
                isActive: tables.speakers.isActive,
              })
              .from(tables.speakers)
          ).toEqual([{ name: 'Late Speaker', isActive: false }]);
        } finally {
          release();
          await Promise.allSettled(pending);
          await sideClient.end();
          await qa.close();
        }
      },
      120000
    );

    it.skipIf(!decision.run)(
      'rolls a speaker status change back when its audit entry cannot be written',
      async () => {
        const { db, qa, tables } = await openNamedUploadScene('Consent audit');
        try {
          const [editor] = await db
            .select({
              id: tables.users.id,
              communityId: tables.users.communityId,
            })
            .from(tables.users)
            .where(eq(tables.users.email, 'pg-named-editor@example.test'));
          const [speaker] = await db
            .insert(tables.speakers)
            .values({
              name: 'Audited Speaker',
              communityId: editor.communityId,
              isActive: true,
            })
            .returning({ id: tables.speakers.id });
          const withdraw = () =>
            new CommunityWritesRepository(db).updateSpeaker(
              editor.communityId,
              editor.id,
              speaker.id,
              { status: 'inactive' }
            );
          const state = async () => ({
            speakers: await db
              .select({ isActive: tables.speakers.isActive })
              .from(tables.speakers)
              .where(eq(tables.speakers.id, speaker.id)),
            audits: await db
              .select({ action: tables.auditEntries.action })
              .from(tables.auditEntries)
              .where(eq(tables.auditEntries.resourceType, 'speaker')),
          });
          // The next test resets the schema, so the constraint cannot outlive
          // a failure here.
          await db.execute(
            sql`alter table audit_entries add constraint refuse_withdrawal check (action <> 'speaker.status.inactive')`
          );
          await expect(withdraw()).rejects.toThrow();
          expect(await state()).toEqual({
            speakers: [{ isActive: true }],
            audits: [],
          });
          await db.execute(
            sql`alter table audit_entries drop constraint refuse_withdrawal`
          );
          expect(await withdraw()).toBe(true);
          expect(await state()).toEqual({
            speakers: [{ isActive: false }],
            audits: [{ action: 'speaker.status.inactive' }],
          });
        } finally {
          await qa.close();
        }
      },
      120000
    );
  }
);
