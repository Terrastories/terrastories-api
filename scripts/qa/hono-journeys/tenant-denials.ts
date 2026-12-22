/**
 * Cross-community denials on the id routes (WF-08): accounts of another
 * community try to delete, abort or take over this community's records. Each
 * attempt answers 404, as a missing id would, and the owner then proves the
 * target is unchanged.
 */
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { tablesFor } from '../../../src/db/dialect.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS_JSON,
} from '../../../src/shared/auth-policy.js';
import type { Journey, Step } from '../runner.js';
import {
  journeyEmail,
  loginSteps,
  seedJourneyCommunity,
  type HonoJourneyContext,
} from './context.js';

const OWNER = 'qa-tenant-owner';
const FOREIGN = 'qa-tenant-foreign';

/** Seeded names, for the content-free log assertion (#191). */
export const TENANT_CULTURAL_STRINGS: readonly string[] = [
  'QA tenant place',
  'QA tenant speaker',
  'QA tenant story',
];

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const data = <T>(body: unknown): T => (body as { data: T }).data;
const notFound = (body: unknown): boolean =>
  (body as { error?: unknown }).error === 'Not found';

export function tenantDenialsJourney(context: HonoJourneyContext): Journey {
  const { db } = context;
  const { loginCodes } = tablesFor(db);
  const ids = { place: 0, speaker: 0, story: 0, attachment: 0, member: 0 };
  const files = { attached: '', loose: '' };
  let upload = '';

  const as = (cookie: string) => ({ useSavedCookie: cookie });

  const create = (
    name: string,
    path: string,
    body: () => unknown,
    keep: (id: unknown) => void
  ): Step => ({
    name,
    method: 'POST',
    path,
    expected: 201,
    ...as('owner'),
    body: {},
    prepare() {
      this.body = body();
    },
    check: (response) => {
      const id = data<{ id?: unknown }>(response).id;
      keep(id);
      return Boolean(id);
    },
  });

  const uploadFile = (which: keyof typeof files): Step => ({
    name: `owner uploads the ${which} file`,
    method: 'POST',
    path: `/v2/media?filename=qa-tenant-${which}.png`,
    expected: 201,
    ...as('owner'),
    rawBody: PNG,
    headers: {
      'content-type': 'image/png',
      'content-length': String(PNG.byteLength),
      'x-content-sha256': createHash('sha256').update(PNG).digest('hex'),
    },
    check: (body) => {
      files[which] = data<{ id: string }>(body).id;
      return Boolean(files[which]);
    },
  });

  /** One attempt from the other community, answered like a missing id. */
  const denied = (
    actor: 'foreign editor' | 'foreign admin',
    method: string,
    route: string,
    path: () => string,
    extra: Partial<Step> = {}
  ): Step => ({
    name: `${actor} is refused ${method} ${route}`,
    method,
    path: route,
    expected: 404,
    prepare: path,
    ...as(actor),
    check: notFound,
    ...extra,
  });

  const unchanged = (
    what: string,
    route: string,
    path: () => string,
    check: (body: unknown) => boolean
  ): Step => ({
    name: `the ${what} is unchanged`,
    method: 'GET',
    path: route,
    expected: 200,
    prepare: path,
    ...as('owner'),
    check,
  });

  const fileUnchanged = (which: keyof typeof files): Step => ({
    name: `the ${which} file is unchanged`,
    method: 'GET',
    path: '/v2/media/:id',
    expected: 200,
    prepare: () => `/v2/media/${files[which]}`,
    ...as('owner'),
    checkBytes: (bytes) =>
      bytes.byteLength === PNG.byteLength &&
      bytes.every((byte, i) => byte === PNG[i]),
  });

  const steps: Step[] = [
    {
      name: 'seed the two communities',
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: async () => {
        const owner = await seedJourneyCommunity(context, OWNER, [
          'admin',
          'member',
        ]);
        ids.member = owner.userIds.member;
        await seedJourneyCommunity(context, FOREIGN, ['admin', 'editor']);
      },
    },
    ...loginSteps(
      context,
      journeyEmail(OWNER, 'admin'),
      'owner',
      'tenant owner',
      '203.0.113.251'
    ),
    ...loginSteps(
      context,
      journeyEmail(OWNER, 'member'),
      'member',
      'tenant member',
      '203.0.113.252'
    ),
    ...loginSteps(
      context,
      journeyEmail(FOREIGN, 'editor'),
      'foreign editor',
      'foreign editor',
      '203.0.113.253'
    ),
    ...loginSteps(
      context,
      journeyEmail(FOREIGN, 'admin'),
      'foreign admin',
      'foreign admin',
      '203.0.113.254'
    ),
    // Unreferenced, so a broken tenant check would delete them, not answer 409.
    create(
      'owner creates the place',
      '/v2/places',
      () => ({ name: 'QA tenant place', latitude: -3.6, longitude: -60.6 }),
      (id) => (ids.place = Number(id))
    ),
    create(
      'owner creates the speaker',
      '/v2/speakers',
      () => ({ name: 'QA tenant speaker' }),
      (id) => (ids.speaker = Number(id))
    ),
    create(
      'owner creates the story',
      '/v2/stories',
      () => ({ title: 'QA tenant story', visibility: 'public' }),
      (id) => (ids.story = Number(id))
    ),
    uploadFile('attached'),
    uploadFile('loose'),
    create(
      'owner attaches a file to the story',
      '/v2/attachments',
      () => ({
        fileId: files.attached,
        ownerType: 'story',
        ownerId: ids.story,
        role: 'story_media',
      }),
      (id) => (ids.attachment = Number(id))
    ),
    create(
      'owner opens an upload session',
      '/v2/media/uploads',
      () => ({
        filename: 'qa-tenant.mp4',
        contentType: 'video/mp4',
        size: 1024 * 1024,
        sha256: 'ab'.repeat(32),
        partSha256: ['cd'.repeat(32)],
      }),
      (id) => (upload = String(id))
    ),

    denied(
      'foreign editor',
      'DELETE',
      '/v2/places/:id',
      () => `/v2/places/${ids.place}`
    ),
    denied(
      'foreign editor',
      'DELETE',
      '/v2/speakers/:id',
      () => `/v2/speakers/${ids.speaker}`
    ),
    denied(
      'foreign editor',
      'DELETE',
      '/v2/stories/:id',
      () => `/v2/stories/${ids.story}`
    ),
    denied(
      'foreign editor',
      'DELETE',
      '/v2/attachments/:id',
      () => `/v2/attachments/${ids.attachment}`
    ),
    ...(['attached', 'loose'] as const).map((which) => ({
      ...denied(
        'foreign editor',
        'DELETE',
        '/v2/media/:id',
        () => `/v2/media/${files[which]}`
      ),
      name: `foreign editor is refused deleting the ${which} file`,
    })),
    denied(
      'foreign editor',
      'POST',
      '/v2/media/uploads/:id/parts/presign',
      () => `/v2/media/uploads/${upload}/parts/presign`
    ),
    denied(
      'foreign editor',
      'PUT',
      '/v2/media/uploads/:id/parts/:partNumber',
      () => `/v2/media/uploads/${upload}/parts/1`,
      {
        headers: {
          'content-length': '1',
          'x-amz-checksum-sha256': createHash('sha256')
            .update(new Uint8Array([0]))
            .digest('base64'),
        },
        rawBody: new Uint8Array([0]),
      }
    ),
    denied(
      'foreign editor',
      'POST',
      '/v2/media/uploads/:id/complete',
      () => `/v2/media/uploads/${upload}/complete`,
      { body: { parts: [{ partNumber: 1, etag: 'qa' }] } }
    ),
    denied(
      'foreign editor',
      'DELETE',
      '/v2/media/uploads/:id',
      () => `/v2/media/uploads/${upload}`
    ),
    denied(
      'foreign admin',
      'POST',
      '/v2/users/:id/login-codes',
      () => `/v2/users/${ids.member}/login-codes`
    ),
    denied(
      'foreign admin',
      'POST',
      '/v2/users/:id/password-reset',
      () => `/v2/users/${ids.member}/password-reset`,
      {
        body: {
          algorithm: ARGON2ID_ALGORITHM,
          salt: Buffer.alloc(16, 7).toString('base64'),
          params: JSON.parse(ARGON2ID_PARAMS_JSON),
          derivedKey: 'ef'.repeat(32),
        },
      }
    ),

    unchanged(
      'place',
      '/v2/places/:id',
      () => `/v2/places/${ids.place}`,
      (body) => data<{ name: string }>(body).name === 'QA tenant place'
    ),
    unchanged(
      'speaker',
      '/v2/speakers/:id',
      () => `/v2/speakers/${ids.speaker}`,
      (body) => data<{ name: string }>(body).name === 'QA tenant speaker'
    ),
    unchanged(
      'story and its attachment',
      '/v2/public/communities/:slug/stories/:storyId',
      () => `/v2/public/communities/${OWNER}/stories/${ids.story}`,
      (body) => {
        const story = data<{
          title: string;
          attachments: { id: number; fileId: string }[];
        }>(body);
        return (
          story.title === 'QA tenant story' &&
          story.attachments.length === 1 &&
          story.attachments[0]!.id === ids.attachment &&
          story.attachments[0]!.fileId === files.attached
        );
      }
    ),
    fileUnchanged('attached'),
    fileUnchanged('loose'),
    {
      name: 'the upload session is still open',
      method: 'POST',
      path: '/v2/media/uploads/:id/parts/presign',
      expected: 200,
      prepare: () => `/v2/media/uploads/${upload}/parts/presign`,
      ...as('owner'),
    },
    {
      name: 'owner aborts the upload session',
      method: 'DELETE',
      path: '/v2/media/uploads/:id',
      expected: 204,
      prepare: () => `/v2/media/uploads/${upload}`,
      ...as('owner'),
    },
    {
      name: 'the member session survived and no login code was issued',
      method: 'GET',
      path: '/v2/auth/me',
      expected: 200,
      ...as('member'),
      prepare: async () => {
        const issued = await db
          .select({ id: loginCodes.id })
          .from(loginCodes)
          .where(
            and(
              eq(loginCodes.userId, ids.member),
              eq(loginCodes.purpose, 'admin_issued')
            )
          );
        if (issued.length !== 0) throw new Error('A login code was issued');
      },
    },
    ...loginSteps(
      context,
      journeyEmail(OWNER, 'member'),
      'member',
      'tenant member with the unchanged password',
      '203.0.113.252'
    ),
  ];
  return { persona: 'tenant_denials', steps };
}
