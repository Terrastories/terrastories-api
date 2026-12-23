/**
 * Speaker withdrawal (SPEC-V2 Appendix A.4) on a real D1 database in workerd:
 * the status change with its audit entry, and the guard that aborts an import
 * batch when a speaker is withdrawn after the commit judged the names. The
 * emulated batch in speaker-withdrawal.test.ts cannot prove D1 accepts either.
 */
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { expect, it } from 'vitest';
import { tablesFor } from '../../src/db/dialect.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import type { FoundationStorage } from '../../src/services/hono-foundation.service.js';
import { deriveUserIdentityColumns } from '../../src/shared/utils/derived-columns.js';
import {
  applyD1Migrations,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from './auth-test-utils.js';

const ORIGIN = 'https://api.example.test';
const NOW = new Date('2026-06-15T12:00:00.000Z');

it('withdraws a speaker and refuses to recreate one on real D1', async () => {
  const mf = startWorkerRuntime(
    'export default { fetch: () => new Response("ok") };'
  );
  try {
    const d1 = await mf.getD1Database('DB');
    await applyD1Migrations(d1);
    const db = drizzle(d1 as any);
    const tables = tablesFor(db);
    const derivedKey = makeDerivedKey();
    const [community] = await db
      .insert(tables.communities)
      .values({
        name: 'D1 Consent',
        slug: 'd1-consent',
        publicStories: true,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning({ id: tables.communities.id });
    const identity = {
      email: 'd1-consent@example.test',
      username: 'd1_consent',
    };
    const [editor] = await db
      .insert(tables.users)
      .values({
        ...identity,
        ...deriveUserIdentityColumns(identity),
        ...(await argon2Seed(derivedKey)),
        firstName: 'D1',
        lastName: 'Editor',
        role: 'editor',
        communityId: community!.id,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning({ id: tables.users.id });
    const [speaker] = await db
      .insert(tables.speakers)
      .values({
        name: 'First Speaker',
        communityId: community!.id,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning({ id: tables.speakers.id });

    // Runs between the commit's own reads and its batch.
    let beforeGuardedBatch: (() => Promise<unknown>) | undefined;
    let guardedBatches = 0;
    const batch = db.batch.bind(db);
    db.batch = (async (
      statements: ReadonlyArray<{ toSQL?: () => { sql: string } }>
    ) => {
      if (statements[0]?.toSQL?.().sql.includes('FROM speakers ws')) {
        guardedBatches += 1;
        await beforeGuardedBatch?.();
      }
      return batch(statements as never);
    }) as never;

    const stored = new Map<string, Uint8Array>();
    const storage: FoundationStorage = {
      async read(key) {
        const bytes = stored.get(key);
        return bytes ? { size: bytes.byteLength, body: bytes } : null;
      },
      async put(key, body) {
        const bytes = new Uint8Array(
          await new Response(body as BodyInit).arrayBuffer()
        );
        stored.set(key, bytes);
        return { size: bytes.byteLength };
      },
      async delete(key) {
        stored.delete(key);
      },
    };
    const app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      storage,
      serverSecret: makeServerSecret(),
      secureCookies: false,
      publicOrigin: ORIGIN,
      corsOrigins: [ORIGIN],
      now: () => NOW,
    });
    const login = await app.request(`${ORIGIN}/v2/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identifier: identity.email,
        communitySlug: 'd1-consent',
        derivedKey,
      }),
    });
    expect(login.status).toBe(200);
    const headers = {
      cookie: (login.headers.get('set-cookie') ?? '').split(';')[0]!,
      origin: ORIGIN,
    };
    const setStatus = (status: 'active' | 'inactive') =>
      app.request(`${ORIGIN}/v2/speakers/${speaker!.id}`, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ status }),
      });
    const speakers = () =>
      db
        .select({
          name: tables.speakers.name,
          active: tables.speakers.isActive,
        })
        .from(tables.speakers)
        .orderBy(asc(tables.speakers.id));

    for (const status of [
      'inactive',
      'inactive',
      'active',
      'inactive',
    ] as const) {
      const response = await setStatus(status);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ data: { status } });
    }
    expect(
      await db
        .select({
          action: tables.auditEntries.action,
          actorId: tables.auditEntries.actorId,
          resourceIds: tables.auditEntries.resourceIds,
        })
        .from(tables.auditEntries)
        .where(eq(tables.auditEntries.resourceType, 'speaker'))
        .orderBy(asc(tables.auditEntries.id))
    ).toEqual(
      ['inactive', 'active', 'inactive'].map((status) => ({
        action: `speaker.status.${status}`,
        actorId: editor!.id,
        resourceIds: [speaker!.id],
      }))
    );

    const importLateSpeaker = async (beforeCommit?: () => Promise<unknown>) => {
      const form = new FormData();
      form.set('kind', 'speakers');
      form.set(
        'file',
        new File(['name\nlate speaker\n'], 'late.csv', { type: 'text/csv' })
      );
      const preview = await app.request(`${ORIGIN}/v2/imports/preview`, {
        method: 'POST',
        headers,
        body: form,
      });
      expect(preview.status).toBe(201);
      const { data } = (await preview.json()) as { data: { id: number } };
      await beforeCommit?.();
      return app.request(`${ORIGIN}/v2/imports/${data.id}/commit`, {
        method: 'POST',
        headers,
      });
    };
    const withdrawLateSpeaker = () =>
      db.insert(tables.speakers).values({
        name: 'Late Speaker',
        communityId: community!.id,
        isActive: false,
        createdAt: NOW,
        updatedAt: NOW,
      });
    const removeLateSpeaker = () =>
      db
        .delete(tables.speakers)
        .where(eq(tables.speakers.name, 'Late Speaker'));

    // Withdrawn before the commit judges the names: no batch is sent.
    expect((await importLateSpeaker(withdrawLateSpeaker)).status).toBe(409);
    expect(guardedBatches).toBe(0);
    expect(await speakers()).toEqual([
      { name: 'First Speaker', active: false },
      { name: 'Late Speaker', active: false },
    ]);
    await removeLateSpeaker();

    // A judged withdrawn speaker takes the imported name before the batch.
    const rename = (name: string) =>
      db
        .update(tables.speakers)
        .set({ name })
        .where(eq(tables.speakers.id, speaker!.id));
    beforeGuardedBatch = () => rename('Late Speaker');
    expect((await importLateSpeaker()).status).toBe(409);
    expect(guardedBatches).toBe(1);
    expect(await speakers()).toEqual([{ name: 'Late Speaker', active: false }]);
    await rename('First Speaker');

    // A speaker is withdrawn between the judgement and the batch.
    beforeGuardedBatch = withdrawLateSpeaker;
    expect((await importLateSpeaker()).status).toBe(409);
    expect(guardedBatches).toBe(2);
    expect(await speakers()).toEqual([
      { name: 'First Speaker', active: false },
      { name: 'Late Speaker', active: false },
    ]);

    // Without the race the same guard passes, although a speaker is withdrawn.
    beforeGuardedBatch = undefined;
    await removeLateSpeaker();
    expect((await importLateSpeaker()).status).toBe(200);
    expect(guardedBatches).toBe(3);
    expect(await speakers()).toEqual([
      { name: 'First Speaker', active: false },
      { name: 'late speaker', active: true },
    ]);
  } finally {
    await mf.dispose();
  }
}, 300_000);
