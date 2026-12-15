/**
 * Real-D1 evidence for the direct-upload duplicate-insert backstop (#323).
 *
 * `MediaWritesRepository.createUploadedMedia` relies on the unique `files`
 * primary key as the concurrency arbiter and re-reads the committed winner
 * when the insert loses. The Node SQLite and PostgreSQL gates cover their
 * dialects; this test runs the same repository/service path against a real D1
 * database under workerd (Miniflare's `DB` binding), the Workers Free profile,
 * so a D1-only error shape cannot quietly turn the loser into a 500.
 *
 * The second test adds the presign-refresh proof (#140): the same service
 * over a D1-backed repository, with the clock injected through the
 * `DirectUploadService` constructor. The service and the R2 bucket fake run
 * in the Node test process; what reaches real D1 is the repository — the
 * community-active gate on every refresh (asserted below by deactivating
 * the community mid-test: refresh answers 403 and the journal is
 * unchanged, and its denied audit row lands) and the audit writes on
 * create/abort (asserted as rows in `audit_entries`, which
 * `auditDecision` only lands when the insert succeeds).
 */
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/d1';
import {
  applyD1Migrations,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';
import {
  FakeR2Bucket,
  handleFakeR2PartRequest,
} from '../helpers/fake-r2-s3.js';
import { MediaWritesRepository } from '../../src/repositories/media-writes.repository.js';
import { MediaWritesService } from '../../src/services/media-writes.service.js';
import { DirectUploadService } from '../../src/services/direct-upload.service.js';
import { createR2Storage } from '../../src/worker.js';
import type { FoundationUser } from '../../src/repositories/hono-foundation.repository.js';
import type { FoundationStorage } from '../../src/services/hono-foundation.service.js';
import type { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';

it('resolves a duplicate File insert on real D1 to the winner row and a 409, without a second row', async () => {
  // Only the D1 binding matters here; the worker itself serves no route.
  const mf = startWorkerRuntime(
    "export default { fetch() { return new Response('ok'); } };"
  );
  try {
    const d1 = await mf.getD1Database('DB');
    await applyD1Migrations(d1);
    await d1.batch([
      d1.prepare(
        "INSERT INTO communities(id,name,slug,is_active,created_at,updated_at) VALUES(1,'Own','own',1,0,0)"
      ),
      d1.prepare(
        "INSERT INTO users(id,email,password_hash,first_name,last_name,role,community_id,is_active,created_at,updated_at) VALUES(1,'editor@own.test','verifier','Ed','Itor','editor',1,1,0,0)"
      ),
    ]);

    const repository = new MediaWritesRepository(drizzle(d1));
    const service = new MediaWritesService(
      repository,
      {} as unknown as FoundationStorage,
      {
        deleteStorageBestEffort: async () => undefined,
      } as unknown as MediaCleanupCoordinator
    );
    const actor: FoundationUser = {
      id: 1,
      email: 'editor@own.test',
      username: null,
      displayName: null,
      passwordHash: 'verifier',
      role: 'editor',
      communityId: 1,
    };
    const input = {
      actor,
      fileId: crypto.randomUUID(),
      storageKey: 'communities/1/media/direct-upload-d1',
      originalName: 'clip.mp4',
      mimeType: 'video/mp4',
      byteSize: 1024,
      checksum: null,
      binding: { userPhotoTargetUserId: null, metadata: null },
      origin: 'https://api.test',
    };

    const first = await service.registerStagedUpload(input);
    expect(first.status).toBe(201);

    // The loser reaches the insert while the winner's row already commits:
    // D1's unique violation is caught and mapped to the replay conflict.
    const loser = await service.registerStagedUpload(input);
    expect(loser.status).toBe(409);
    expect(loser.body).toEqual({ error: 'Conflict' });

    const count = await d1
      .prepare('SELECT COUNT(*) AS total FROM files WHERE id = ?')
      .bind(input.fileId)
      .first<{ total: number }>();
    expect(Number(count?.total)).toBe(1);
    const winner = await d1
      .prepare('SELECT storage_key FROM files WHERE id = ?')
      .bind(input.fileId)
      .first<{ storage_key: string }>();
    expect(winner?.storage_key).toBe(input.storageKey);
  } finally {
    await mf.dispose();
  }
}, 30000);

it('enforces presign refresh +2 h, the 12 h cap and 410 on D1 under an injected clock (#140)', async () => {
  const mf = startWorkerRuntime(
    "export default { fetch() { return new Response('ok'); } };"
  );
  try {
    const d1 = await mf.getD1Database('DB');
    await applyD1Migrations(d1);
    await d1.batch([
      d1.prepare(
        "INSERT INTO communities(id,name,slug,is_active,created_at,updated_at) VALUES(1,'Own','own',1,0,0)"
      ),
      d1.prepare(
        "INSERT INTO users(id,email,password_hash,first_name,last_name,role,community_id,is_active,created_at,updated_at) VALUES(1,'editor@own.test','verifier','Ed','Itor','editor',1,1,0,0)"
      ),
    ]);

    const bucket = new FakeR2Bucket();
    const s3Config = {
      accountId: 'testaccount',
      bucketName: 'media-test',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
    };
    const storage = createR2Storage(bucket.asR2Bucket(), s3Config);
    const repository = new MediaWritesRepository(drizzle(d1));
    const cleanup = {
      deleteStorageBestEffort: async () => undefined,
    } as unknown as MediaCleanupCoordinator;
    const media = new MediaWritesService(repository, storage, cleanup);
    const actor: FoundationUser = {
      id: 1,
      email: 'editor@own.test',
      username: null,
      displayName: null,
      passwordHash: 'verifier',
      role: 'editor',
      communityId: 1,
    };

    // Injected clock: `DirectUploadService` takes `now` as its last argument.
    // The .500 fraction puts the 12 h cap mid-second, which is what makes
    // the final-second presign assertions below meaningful.
    const T0 = Date.parse('2026-06-01T12:00:00.500Z');
    const HOUR_MS = 60 * 60 * 1000;
    let nowMs = T0;
    const service = new DirectUploadService(
      repository,
      storage,
      cleanup,
      media,
      () => new Date(nowMs)
    );
    const reissue = async (id: string) => {
      const result = await service.reissueParts(actor, id, 'https://api.test');
      if (result.status !== 200) {
        throw new Error(`presign -> ${result.status}`);
      }
      return result.body.data;
    };
    const putViaFakeS3 = (
      target: { url: string; headers: Record<string, string> },
      body: Uint8Array,
      now: number
    ) =>
      handleFakeR2PartRequest(
        bucket,
        { ...s3Config, now: () => now },
        {
          method: 'PUT',
          url: new URL(target.url),
          header: (name) =>
            name === 'content-length'
              ? String(body.byteLength)
              : (target.headers[name] ?? ''),
          body,
        }
      );

    const bytes = new Uint8Array(1024);
    bytes.set(
      [
        0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2,
        0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
      ],
      0
    );
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const created = await service.createUpload(
      actor,
      {
        filename: 'clip.mp4',
        contentType: 'video/mp4',
        size: bytes.byteLength,
        sha256,
        partSha256: [sha256],
      },
      'https://api.test'
    );
    if (created.status !== 201) {
      throw new Error(`create -> ${created.status}`);
    }
    const session = created.body.data;
    expect(session.mode).toBe('presigned');
    expect(Date.parse(session.expiresAt)).toBe(T0 + 2 * HOUR_MS);
    // The create audit reached real D1 (auditDecision swallows insert
    // failures, so the row's presence is the proof the D1 write landed).
    const createAudit = await d1
      .prepare(
        "SELECT COUNT(*) AS total FROM audit_entries WHERE action = 'media.upload.session' AND outcome = 'success' AND actor_id = 1"
      )
      .first<{ total: number }>();
    expect(Number(createAudit?.total)).toBe(1);
    const superseded = session.parts[0]!;
    const signedAt = new URL(superseded.url).searchParams;
    expect(signedAt.get('X-Amz-Date')).toBe('20260601T120000Z');
    expect(signedAt.get('X-Amz-Expires')).toBe('7200');

    // Refresh at T0 + 1 h: expiry is exactly refresh time + 2 h, persisted
    // in the session journal.
    nowMs = T0 + HOUR_MS;
    const refreshed = await reissue(session.id);
    expect(Date.parse(refreshed.expiresAt)).toBe(T0 + 3 * HOUR_MS);
    const refreshedParams = new URL(refreshed.parts[0]!.url).searchParams;
    expect(refreshedParams.get('X-Amz-Date')).toBe('20260601T130000Z');
    expect(refreshedParams.get('X-Amz-Expires')).toBe('7200');
    const journal = JSON.parse(
      new TextDecoder().decode(
        bucket.objects.get(`communities/1/.multipart/${session.id}.json`)!
      )
    ) as { createdAt: number; expiresAt: number };
    expect(journal.createdAt).toBe(T0);
    expect(journal.expiresAt).toBe(T0 + 3 * HOUR_MS);

    // The refresh gate reads real D1: with the community deactivated the
    // same refresh answers 403 and leaves the persisted journal untouched.
    await d1.prepare('UPDATE communities SET is_active = 0 WHERE id = 1').run();
    const gated = await service.reissueParts(
      actor,
      session.id,
      'https://api.test'
    );
    expect(gated.status).toBe(403);
    const gatedJournal = JSON.parse(
      new TextDecoder().decode(
        bucket.objects.get(`communities/1/.multipart/${session.id}.json`)!
      )
    ) as { createdAt: number; expiresAt: number };
    expect(gatedJournal.createdAt).toBe(T0);
    expect(gatedJournal.expiresAt).toBe(T0 + 3 * HOUR_MS);
    // The gate's denial also landed in real D1 as an audit row.
    const deniedAudit = await d1
      .prepare(
        "SELECT COUNT(*) AS total FROM audit_entries WHERE action = 'media.upload' AND outcome = 'denied' AND actor_id = 1"
      )
      .first<{ total: number }>();
    expect(Number(deniedAudit?.total)).toBe(1);
    await d1.prepare('UPDATE communities SET is_active = 1 WHERE id = 1').run();

    // One second past the original signatures, before the refreshed expiry:
    // the superseded URL is refused, the reissued one is accepted.
    const checkAt = T0 + 2 * HOUR_MS + 1000;
    const expired = await putViaFakeS3(superseded, bytes, checkAt);
    expect(expired.status).toBe(403);
    expect(expired.body).toContain('<Code>AccessDenied</Code>');
    expect(expired.body).toContain('<Message>Request has expired</Message>');
    expect(
      (await putViaFakeS3(refreshed.parts[0]!, bytes, checkAt)).status
    ).toBe(200);

    // Refresh never extends beyond creation + 12 h, and the signed TTL is
    // capped to the remaining lifetime as well.
    nowMs = T0 + 11 * HOUR_MS;
    const capped = await reissue(session.id);
    expect(Date.parse(capped.expiresAt)).toBe(T0 + 12 * HOUR_MS);
    expect(
      new URL(capped.parts[0]!.url).searchParams.get('X-Amz-Expires')
    ).toBe('3600');

    nowMs = T0 + 12 * HOUR_MS - 60_000;
    const lastMinute = await reissue(session.id);
    expect(Date.parse(lastMinute.expiresAt)).toBe(T0 + 12 * HOUR_MS);
    expect(
      new URL(lastMinute.parts[0]!.url).searchParams.get('X-Amz-Expires')
    ).toBe('60');

    // Final second before the cap (the cap falls at .500): one whole
    // signed second still fits 600 ms out, and its URL must be refused
    // just after the cap. 100 ms out, in the cap's own UTC second, no
    // whole signed second fits, so presign must answer 410 instead of
    // issuing a 1 s URL that would outlive the cap.
    const cap = T0 + 12 * HOUR_MS;
    nowMs = cap - 600;
    const finalSecond = await reissue(session.id);
    expect(Date.parse(finalSecond.expiresAt)).toBe(cap);
    const finalParams = new URL(finalSecond.parts[0]!.url).searchParams;
    expect(finalParams.get('X-Amz-Date')).toBe('20260601T235959Z');
    expect(finalParams.get('X-Amz-Expires')).toBe('1');
    // The signed expiry (whole-second start + TTL) never exceeds the cap.
    const finalAmzDate = finalParams.get('X-Amz-Date')!;
    const finalSignedExpiryMs =
      Date.parse(
        finalAmzDate.replace(
          /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
          '$1-$2-$3T$4:$5:$6Z'
        )
      ) +
      Number(finalParams.get('X-Amz-Expires')) * 1000;
    expect(finalSignedExpiryMs).toBeLessThanOrEqual(cap);
    expect(finalSignedExpiryMs).toBe(cap - 500);
    // Accepted just before its signed expiry (cap - 500), refused after
    // the cap: the signed window ends by the cap on either side.
    expect(
      (await putViaFakeS3(finalSecond.parts[0]!, bytes, cap - 501)).status
    ).toBe(200);
    const afterCap = await putViaFakeS3(finalSecond.parts[0]!, bytes, cap + 1);
    expect(afterCap.status).toBe(403);
    expect(afterCap.body).toContain('<Message>Request has expired</Message>');
    // The capped expiry is the persisted journal, not just the reply.
    const cappedJournal = JSON.parse(
      new TextDecoder().decode(
        bucket.objects.get(`communities/1/.multipart/${session.id}.json`)!
      )
    ) as { createdAt: number; expiresAt: number };
    expect(cappedJournal.createdAt).toBe(T0);
    expect(cappedJournal.expiresAt).toBe(cap);

    nowMs = cap - 100;
    const tooLate = await service.reissueParts(
      actor,
      session.id,
      'https://api.test'
    );
    expect(tooLate.status).toBe(410);
    if (tooLate.status !== 410) throw new Error(`presign -> ${tooLate.status}`);
    expect(tooLate.body).toEqual({ error: 'Upload session expired' });

    nowMs = T0 + 12 * HOUR_MS;
    const gone = await service.reissueParts(
      actor,
      session.id,
      'https://api.test'
    );
    expect(gone.status).toBe(410);
    if (gone.status !== 410) throw new Error(`presign -> ${gone.status}`);
    expect(gone.body).toEqual({ error: 'Upload session expired' });

    expect((await service.abortUpload(actor, session.id)).status).toBe(204);
    const abortAudit = await d1
      .prepare(
        "SELECT COUNT(*) AS total FROM audit_entries WHERE action = 'media.upload.abort' AND outcome = 'success' AND actor_id = 1"
      )
      .first<{ total: number }>();
    expect(Number(abortAudit?.total)).toBe(1);
  } finally {
    await mf.dispose();
  }
}, 30000);
