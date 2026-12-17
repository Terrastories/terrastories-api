/**
 * #149 (S15): PostgreSQL write failure injection. `pg_terminate_backend`
 * (from a separate control connection) kills a real app backend
 * mid-transaction; it must roll back completely and the next request on
 * the same app/pool must succeed. Covered: story create (edges + audit),
 * story-media attach (attachment row + audit), import commit (imported
 * rows, staged activation, success audit). Deterministic kill point, no
 * product test hook: a test-installed `BEFORE INSERT` trigger on
 * `audit_entries` (last write of each transaction) takes an advisory lock
 * the control connection already holds; poll `pg_locks` for the ungranted
 * lock, terminate only that pid, then release. Only success audits are
 * gated so import failed-commit compensation proceeds. Gated like the
 * other persona wrappers: only `npm run qa:personas:postgres`, else skip.
 */
import { describe, expect, it } from 'vitest';
import {
  decidePostgresPersonaQa,
  openPersonaQaDatabase,
} from '../../../scripts/qa/qa-database.js';
import { tablesFor } from '../../../src/db/dialect.js';
import { createPostgresClient } from '../../../src/db/index.js';
import { createHonoApp } from '../../../src/hono-app.js';
import { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';
import { MediaCleanupCoordinator } from '../../../src/services/media-cleanup.service.js';
import type { FoundationStorage } from '../../../src/services/hono-foundation.service.js';
import { deriveUserIdentityColumns } from '../../../src/shared/utils/derived-columns.js';
import { ImportManifestDetailResponseSchema } from '../../../src/shared/schemas/imports.js';
import { MediaUploadResponseSchema } from '../../../src/shared/schemas/media-v2.js';
import { StoryWriteResponseSchema } from '../../../src/shared/schemas/story-writes.js';
import { assertPutSha256, rawUploadRequest } from '../../helpers/raw-upload.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from '../../hono/auth-test-utils.js';

const decision = decidePostgresPersonaQa(
  process.env.QA_PERSONAS_POSTGRES,
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

const API_ORIGIN = 'https://api.example.test';
const CLIENT_ORIGIN = 'https://app.example.test';
const APP_NOW = new Date('2026-06-15T12:00:00.000Z');
const DERIVED_KEY = makeDerivedKey();
const CONTROL_NAME = 'tsapi-s15-control';
// Advisory-lock classes (first key half) gating each killed write.
const STORY_LOCK = 14901;
const ATTACH_LOCK = 14902;
const IMPORT_LOCK = 14903;
const ALL_LOCKS = [STORY_LOCK, ATTACH_LOCK, IMPORT_LOCK];

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

type ControlClient = ReturnType<typeof createPostgresClient>;

/** In-memory bytes honouring the storage put contract. */
function memoryStorage(): {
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
          : new Uint8Array(await new Response(body).arrayBuffer());
      assertPutSha256(bytes, opts?.sha256);
      store.set(storageKey, bytes);
      return { size: bytes.byteLength };
    },
    async delete(storageKey) {
      store.delete(storageKey);
    },
  };
  return { store, storage };
}

/** A fresh database with one community, editor, place and speaker, logged in. */
async function openScene() {
  const qa = await openPersonaQaDatabase();
  const db = qa.db;
  const tables = tablesFor(db);
  const [community] = await db
    .insert(tables.communities)
    .values({
      name: 'S15 Failure Injection',
      slug: 's15-failure-injection',
      publicStories: true,
      isActive: true,
    })
    .returning({ id: tables.communities.id, slug: tables.communities.slug });
  const email = 's15-editor@example.test';
  const username = 's15_editor';
  await db.insert(tables.users).values({
    email,
    username,
    ...deriveUserIdentityColumns({ email, username }),
    ...(await argon2Seed(DERIVED_KEY)),
    firstName: 'S15',
    lastName: 'Editor',
    role: 'editor',
    communityId: community!.id,
    isActive: true,
  });
  const [place] = await db
    .insert(tables.places)
    .values({
      name: 'S15 Place',
      communityId: community!.id,
      isRestricted: false,
    })
    .returning({ id: tables.places.id });
  const [speaker] = await db
    .insert(tables.speakers)
    .values({
      name: 'S15 Speaker',
      communityId: community!.id,
    })
    .returning({ id: tables.speakers.id });
  const mem = memoryStorage();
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
  return {
    qa,
    db,
    tables,
    app,
    store: mem.store,
    cookie,
    placeId: place!.id,
    speakerId: speaker!.id,
  };
}

type Scene = Awaited<ReturnType<typeof openScene>>;

/** Stage one PNG upload; returns its file id. */
async function uploadPhoto(scene: Scene, filename: string): Promise<string> {
  const upload = rawUploadRequest({
    filename,
    contentType: 'image/png',
    bytes: PNG_BYTES,
  });
  const staged = await scene.app.request(
    `${API_ORIGIN}/v2/media${upload.search}`,
    {
      method: 'POST',
      headers: {
        ...upload.headers,
        cookie: scene.cookie,
        origin: CLIENT_ORIGIN,
      },
      body: upload.body,
    }
  );
  expect(staged.status).toBe(201);
  return MediaUploadResponseSchema.parse(await staged.json()).data.id;
}

/** `POST /v2/imports/preview`: one place whose photo is the staged upload. */
function postPreview(scene: Scene, stagedId: string): Promise<Response> {
  const form = new FormData();
  form.set('kind', 'places');
  form.set('mediaFileIds', JSON.stringify([stagedId]));
  form.set(
    'file',
    new Blob(['name,photo\nS15 Imported Place,' + stagedId + '\n'], {
      type: 'text/csv',
    }),
    'places.csv'
  );
  return scene.app.request(`${API_ORIGIN}/v2/imports/preview`, {
    method: 'POST',
    headers: { origin: CLIENT_ORIGIN, cookie: scene.cookie },
    body: form,
  });
}

/**
 * Install the gate: the success audit is the last write of each target
 * transaction, so blocking there leaves every earlier write of that
 * transaction uncommitted but already applied in the doomed backend.
 */
async function installHoldTrigger(control: ControlClient): Promise<void> {
  await control.unsafe(`
    CREATE OR REPLACE FUNCTION tsapi_s15_hold_audit() RETURNS trigger
    LANGUAGE plpgsql AS $func$
    BEGIN
      IF NEW.outcome = 'success' AND NEW.action = 'story.visibility.public' THEN PERFORM pg_advisory_xact_lock(${STORY_LOCK}, 1);
      ELSIF NEW.outcome = 'success' AND NEW.action = 'attachment.create' THEN PERFORM pg_advisory_xact_lock(${ATTACH_LOCK}, 1);
      ELSIF NEW.outcome = 'success' AND NEW.action = 'import.commit' THEN PERFORM pg_advisory_xact_lock(${IMPORT_LOCK}, 1);
      END IF;
      RETURN NEW;
    END
    $func$`);
  await control.unsafe(
    'DROP TRIGGER IF EXISTS tsapi_s15_hold_audit_trg ON audit_entries'
  );
  await control.unsafe(`
    CREATE TRIGGER tsapi_s15_hold_audit_trg
    BEFORE INSERT ON audit_entries
    FOR EACH ROW EXECUTE FUNCTION tsapi_s15_hold_audit()`);
}

async function dropHoldTrigger(control: ControlClient): Promise<void> {
  await control.unsafe(
    'DROP TRIGGER IF EXISTS tsapi_s15_hold_audit_trg ON audit_entries'
  );
  await control.unsafe('DROP FUNCTION IF EXISTS tsapi_s15_hold_audit()');
}

async function holdLock(control: ControlClient, lockClass: number) {
  await control.unsafe('SELECT pg_advisory_lock($1, $2)', [lockClass, 1]);
}

async function releaseLock(
  control: ControlClient,
  lockClass: number
): Promise<void> {
  // Unlocking an unheld advisory lock only earns a server warning, and the
  // `finally` sweep releases every class whether held or not.
  const rows = (await control.unsafe(
    "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND classid=$1 AND objid=1 AND pid=pg_backend_pid()",
    [lockClass]
  )) as unknown as Array<unknown>;
  if (rows.length === 0) return;
  await control.unsafe('SELECT pg_advisory_unlock($1, $2)', [lockClass, 1]);
}

/**
 * Wait until `pending` is provably blocked on the held advisory lock, then
 * terminate exactly that backend. A request that settles first fails fast
 * with its status instead of hanging until the test timeout.
 */
async function terminateBlockedBackend(
  control: ControlClient,
  lockClass: number,
  pending: Promise<Response>
): Promise<void> {
  let settledStatus: number | undefined;
  void pending.then(
    (response) => {
      settledStatus = response.status;
    },
    () => {
      settledStatus = -1;
    }
  );
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (settledStatus !== undefined) {
      throw new Error(
        `the request finished with ${settledStatus} before blocking on the advisory lock`
      );
    }
    const rows = (await control.unsafe(
      "SELECT pid FROM pg_locks WHERE locktype='advisory' AND NOT granted AND classid=$1 AND objid=1",
      [lockClass]
    )) as unknown as Array<{ pid: number }>;
    if (rows.length > 0) {
      const [terminated] = (await control.unsafe(
        'SELECT pg_terminate_backend($1) AS terminated',
        [rows[0]!.pid]
      )) as unknown as Array<{ terminated: unknown }>;
      expect(terminated?.terminated, 'backend must be terminated').toBe(true);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `no backend blocked on advisory lock class ${lockClass} within 15s`
  );
}

function openControl(url: string): ControlClient {
  return createPostgresClient(url, {
    max: 1,
    connect_timeout: 5,
    connection: { application_name: CONTROL_NAME },
  });
}

/**
 * Close a scene whose pooled backends were terminated server-side.
 * `pg_terminate_backend` leaves no server backend behind, yet the pool's
 * plain `end()` can stay pending on the dead socket — observed locally with
 * zero backends in `pg_stat_activity` while `qa.close()` never returned.
 * Force-close with a timeout first so the QA handle's own `end()` resolves.
 */
async function closeScene(scene: Scene | undefined): Promise<void> {
  if (!scene) return;
  const client = (scene.db as any).$client as
    { end: (options?: { timeout: number }) => Promise<unknown> } | undefined;
  if (client) {
    await client.end({ timeout: 5 }).catch(() => undefined);
  }
  await scene.qa.close();
}

/** Row count for a literal table (test-only names) with an optional filter. */
async function rowCount(
  control: ControlClient,
  table: string,
  where = '',
  params: Array<string | number> = []
): Promise<number> {
  const [row] = (await control.unsafe(
    `SELECT count(*)::int AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`,
    params
  )) as unknown as Array<{ n: number }>;
  return row!.n;
}

/** Release held locks, drop the gate, settle any request, close both clients. */
async function cleanup(
  control: ControlClient,
  scene: Scene | undefined,
  pending: Promise<Response> | undefined,
  triggerInstalled: boolean
): Promise<void> {
  for (const lockClass of ALL_LOCKS) {
    await releaseLock(control, lockClass).catch((error: unknown) => {
      console.error(
        `[s15] failed to release advisory lock class ${lockClass}`,
        error
      );
    });
  }
  if (triggerInstalled) {
    await dropHoldTrigger(control).catch((error: unknown) => {
      console.error('[s15] failed to drop the hold trigger', error);
    });
  }
  await pending?.catch(() => undefined);
  await control.end().catch(() => undefined);
  await closeScene(scene);
}

function targetUrl(): string {
  if (decision.target.status !== 'ready')
    throw new Error(
      `qa:personas:postgres requires a PostgreSQL target: ${decision.target.reason}`
    );
  return decision.target.url;
}

describe(
  decision.run
    ? 'PostgreSQL write failure injection (#149)'
    : `PostgreSQL write failure injection (#149) — skipped: ${decision.reason}`,
  () => {
    it.skipIf(!decision.run)(
      'rolls back a killed story create and story-media attach completely, then serves the retry',
      async () => {
        const control = openControl(targetUrl());
        let scene: Scene | undefined;
        let pending: Promise<Response> | undefined;
        let triggerInstalled = false;
        try {
          scene = await openScene();
          const { app, cookie } = scene;
          const photoId = await uploadPhoto(scene, 'story-pic.png');
          const writeHeaders = {
            'content-type': 'application/json',
            cookie,
            origin: CLIENT_ORIGIN,
          };
          await installHoldTrigger(control);
          triggerInstalled = true;

          const createStory = () =>
            app.request(`${API_ORIGIN}/v2/stories`, {
              method: 'POST',
              headers: writeHeaders,
              body: JSON.stringify({
                title: 'S15 Doomed Story',
                description: 'A story whose create must roll back.',
                visibility: 'public',
                language: 'en',
                interviewLocationId: scene!.placeId,
                interviewerId: scene!.speakerId,
                placeIds: [scene!.placeId],
                speakerIds: [scene!.speakerId],
              }),
            });

          // Mid-write kill: story + both edges are inserted in the doomed
          // transaction and its visibility audit blocks on the held lock.
          await holdLock(control, STORY_LOCK);
          pending = createStory();
          await terminateBlockedBackend(control, STORY_LOCK, pending);
          const killedStory = await pending;
          pending = undefined;
          await releaseLock(control, STORY_LOCK);
          expect(killedStory.status).toBe(500);

          // Full rollback: no story, no edges, no journal (audit) entry.
          expect(await rowCount(control, 'stories')).toBe(0);
          expect(await rowCount(control, 'story_places')).toBe(0);
          expect(await rowCount(control, 'story_speakers')).toBe(0);
          expect(
            await rowCount(
              control,
              'audit_entries',
              "action='story.visibility.public'"
            )
          ).toBe(0);

          // The next request on the same app/pool succeeds.
          const created = await createStory();
          expect(created.status).toBe(201);
          const storyId = StoryWriteResponseSchema.parse(await created.json())
            .data.id;

          // Mid-write kill on the story-media attach: the attachment row is
          // inserted in the doomed transaction and its success audit blocks.
          const attachPhoto = () =>
            app.request(`${API_ORIGIN}/v2/attachments`, {
              method: 'POST',
              headers: writeHeaders,
              body: JSON.stringify({
                fileId: photoId,
                ownerType: 'story',
                ownerId: storyId,
                role: 'story_media',
              }),
            });
          await holdLock(control, ATTACH_LOCK);
          pending = attachPhoto();
          await terminateBlockedBackend(control, ATTACH_LOCK, pending);
          const killedAttach = await pending;
          pending = undefined;
          await releaseLock(control, ATTACH_LOCK);
          expect(killedAttach.status).toBe(500);

          // No orphan attachment or success journal; the upload is still
          // the editor's active, unattached staging file.
          expect(
            await rowCount(control, 'attachments', 'file_id=$1', [photoId])
          ).toBe(0);
          expect(
            await rowCount(
              control,
              'audit_entries',
              "action='attachment.create' AND outcome='success'"
            )
          ).toBe(0);
          const [photo] = (await control.unsafe(
            'SELECT is_active AS "isActive" FROM files WHERE id = $1',
            [photoId]
          )) as unknown as Array<{ isActive: boolean }>;
          expect(photo?.isActive).toBe(true);

          // The retry attaches cleanly on the same app/pool.
          const attached = await attachPhoto();
          expect(attached.status).toBe(201);
          expect(
            await rowCount(control, 'attachments', 'file_id=$1', [photoId])
          ).toBe(1);
        } finally {
          await cleanup(control, scene, pending, triggerInstalled);
        }
      },
      120000
    );

    it.skipIf(!decision.run)(
      'rolls back a killed import commit with no partial import or orphan staged binding, then serves reads',
      async () => {
        const control = openControl(targetUrl());
        let scene: Scene | undefined;
        let pending: Promise<Response> | undefined;
        let triggerInstalled = false;
        try {
          scene = await openScene();
          const { app, cookie, store } = scene;
          const stagedId = await uploadPhoto(scene, 'import-pic.png');
          const [stagedRow] = (await control.unsafe(
            'SELECT path FROM files WHERE id = $1',
            [stagedId]
          )) as unknown as Array<{ path: string }>;
          const stagedPath = stagedRow!.path;
          expect(store.has(stagedPath)).toBe(true);

          const preview = await postPreview(scene, stagedId);
          expect(preview.status).toBe(201);
          const manifestId = ImportManifestDetailResponseSchema.parse(
            await preview.json()
          ).data.id;
          // Precondition: held by the preview, unreachable as staging.
          const [held] = (await control.unsafe(
            'SELECT is_active AS "isActive" FROM files WHERE id = $1',
            [stagedId]
          )) as unknown as Array<{ isActive: boolean }>;
          expect(held?.isActive).toBe(false);

          await installHoldTrigger(control);
          triggerInstalled = true;

          // Mid-commit kill: the imported place, its attachment and the
          // staged-file activation sit in the doomed transaction while the
          // import.commit success audit blocks on the held lock.
          await holdLock(control, IMPORT_LOCK);
          pending = app.request(
            `${API_ORIGIN}/v2/imports/${manifestId}/commit`,
            {
              method: 'POST',
              headers: { cookie, origin: CLIENT_ORIGIN },
            }
          );
          await terminateBlockedBackend(control, IMPORT_LOCK, pending);
          const killedCommit = await pending;
          pending = undefined;
          await releaseLock(control, IMPORT_LOCK);
          expect(killedCommit.status).toBe(500);
          expect(await killedCommit.json()).toEqual({
            error: 'Import commit failed; no records were applied',
            code: 'import_commit_failed',
          });

          // No partial import: the outcome is the service's failed-commit
          // compensation, never a committed or half-applied manifest.
          const [manifest] = (await control.unsafe(
            'SELECT status, committed_at AS "committedAt" FROM import_manifests WHERE id=$1',
            [manifestId]
          )) as unknown as Array<{ status: string; committedAt: unknown }>;
          expect(manifest?.status).toBe('failed');
          expect(manifest?.committedAt).toBeNull();
          expect(
            await rowCount(control, 'places', 'name=$1', ['S15 Imported Place'])
          ).toBe(0);
          // No orphan staged binding: no attachment to the staged file, no
          // success journal, and the held file row and bytes are gone.
          expect(
            await rowCount(control, 'attachments', 'file_id=$1', [stagedId])
          ).toBe(0);
          expect(
            await rowCount(
              control,
              'audit_entries',
              "action='import.commit' AND outcome='success'"
            )
          ).toBe(0);
          expect(await rowCount(control, 'files', 'id=$1', [stagedId])).toBe(0);
          expect(store.has(stagedPath)).toBe(false);

          // The next request succeeds on the same app/pool.
          await dropHoldTrigger(control);
          triggerInstalled = false;
          const places = await app.request(`${API_ORIGIN}/v2/places`, {
            headers: { cookie },
          });
          expect(places.status).toBe(200);
          const detail = await app.request(
            `${API_ORIGIN}/v2/imports/${manifestId}`,
            { headers: { cookie } }
          );
          expect(detail.status).toBe(200);
        } finally {
          await cleanup(control, scene, pending, triggerInstalled);
        }
      },
      120000
    );
  }
);
