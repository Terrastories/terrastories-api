/**
 * Cross-community denials on the id routes (WF-08): accounts of another
 * community try to change, delete, abort or take over this community's records. Each
 * attempt answers 404, as a missing id would, and the owner then proves the
 * target is unchanged.
 *
 * The acting account always has the role and ownership the route asks for, so
 * only the community check stands in its way: the other community's
 * administrator, or (upload sessions are bound to their uploader) the uploader
 * itself after moving to the other community.
 */
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { tablesFor } from '../../../src/db/dialect.js';
import { directUploadJournalKey } from '../../../src/services/direct-upload.types.js';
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

export function tenantDenialsJourney(
  context: HonoJourneyContext & {
    readMedia: (key: string) => Promise<Uint8Array | null>;
  }
): Journey {
  const { db, readMedia } = context;
  const { loginCodes, users } = tablesFor(db);
  const communities = { owner: 0, foreign: 0 };
  let uploaderId = 0;
  let storedSession = '';
  let memberSession = '';
  const ids = {
    place: 0,
    speaker: 0,
    story: 0,
    storyPlace: 0,
    storySpeaker: 0,
    link: 0,
    attachment: 0,
    member: 0,
  };
  const files = { attached: '', loose: '' };
  let upload = '';

  const readSession = async (): Promise<string> => {
    const bytes = await readMedia(
      directUploadJournalKey(`communities/${communities.owner}`, upload)
    );
    if (!bytes) throw new Error('No stored upload session');
    return new TextDecoder().decode(bytes);
  };

  /** Move the uploader to another community and sign in again there. */
  const moveUploader = (
    to: keyof typeof communities,
    label: string
  ): Step[] => [
    {
      name: `move the uploader to the ${to} community`,
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: async () => {
        await db
          .update(users)
          .set({ communityId: communities[to] })
          .where(eq(users.id, uploaderId));
      },
    },
    ...loginSteps(
      context,
      journeyEmail(OWNER, 'editor'),
      'uploader',
      label,
      '203.0.113.253'
    ),
  ];

  const as = (cookie: string) => ({ useSavedCookie: cookie });

  const create = (
    name: string,
    path: string,
    body: () => unknown,
    keep: (id: unknown) => void,
    cookie = 'owner'
  ): Step => ({
    name,
    method: 'POST',
    path,
    expected: 201,
    ...as(cookie),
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
    actor: 'uploader' | 'foreign admin',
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
          'editor',
          'member',
        ]);
        ids.member = owner.userIds.member;
        uploaderId = owner.userIds.editor;
        communities.owner = owner.communityId;
        const foreign = await seedJourneyCommunity(context, FOREIGN, ['admin']);
        communities.foreign = foreign.communityId;
      },
    },
    ...loginSteps(
      context,
      journeyEmail(OWNER, 'admin'),
      'owner',
      'tenant owner',
      '203.0.113.251'
    ),
    // A device session, so it has a handle an administrator could revoke.
    ...loginSteps(
      context,
      journeyEmail(OWNER, 'member'),
      'member',
      'tenant member',
      '203.0.113.252'
    ).map((step) =>
      step.path === '/v2/auth/login'
        ? { ...step, body: { ...(step.body as object), deviceSession: true } }
        : step
    ),
    {
      name: 'owner lists the member device sessions',
      method: 'GET',
      path: '/v2/users/:id/sessions',
      expected: 200,
      ...as('owner'),
      prepare: () => `/v2/users/${ids.member}/sessions`,
      check: (body) => {
        const sessions = data<{ handle: string }[]>(body);
        memberSession = sessions[0]?.handle ?? '';
        return sessions.length === 1 && memberSession !== '';
      },
    },
    ...loginSteps(
      context,
      journeyEmail(OWNER, 'editor'),
      'uploader',
      'tenant uploader',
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
      'owner creates the place of the story',
      '/v2/places',
      () => ({ name: 'QA tenant place', latitude: -3.7, longitude: -60.7 }),
      (id) => (ids.storyPlace = Number(id))
    ),
    create(
      'owner creates the speaker of the story',
      '/v2/speakers',
      () => ({ name: 'QA tenant speaker' }),
      (id) => (ids.storySpeaker = Number(id))
    ),
    create(
      'owner creates the story',
      '/v2/stories',
      () => ({
        title: 'QA tenant story',
        visibility: 'public',
        placeIds: [ids.storyPlace],
        speakerIds: [ids.storySpeaker],
      }),
      (id) => (ids.story = Number(id))
    ),
    {
      name: 'owner adds an external link',
      method: 'POST',
      path: '/v2/stories/:id/external-links',
      expected: 201,
      ...as('owner'),
      prepare: () => `/v2/stories/${ids.story}/external-links`,
      body: { url: 'https://video.example.test/qa/tenant' },
      check: (body) => (ids.link = data<{ id: number }>(body).id) > 0,
    },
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
      'uploader opens an upload session',
      '/v2/media/uploads',
      () => ({
        filename: 'qa-tenant.mp4',
        contentType: 'video/mp4',
        size: 1024 * 1024,
        sha256: 'ab'.repeat(32),
        partSha256: ['cd'.repeat(32)],
      }),
      (id) => (upload = String(id)),
      'uploader'
    ),
    {
      name: 'record the stored upload session',
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: async () => {
        storedSession = await readSession();
      },
    },

    denied(
      'foreign admin',
      'DELETE',
      '/v2/places/:id',
      () => `/v2/places/${ids.place}`
    ),
    denied(
      'foreign admin',
      'DELETE',
      '/v2/speakers/:id',
      () => `/v2/speakers/${ids.speaker}`
    ),
    denied(
      'foreign admin',
      'PATCH',
      '/v2/stories/:id',
      () => `/v2/stories/${ids.story}`,
      { body: { title: 'Changed' } }
    ),
    ...(['places', 'speakers'] as const).map((relation) =>
      denied(
        'foreign admin',
        'PUT',
        `/v2/stories/:id/${relation}`,
        () => `/v2/stories/${ids.story}/${relation}`,
        { body: { [relation === 'places' ? 'placeIds' : 'speakerIds']: [] } }
      )
    ),
    denied(
      'foreign admin',
      'POST',
      '/v2/stories/:id/external-links',
      () => `/v2/stories/${ids.story}/external-links`,
      { body: { url: 'https://video.example.test/qa/foreign' } }
    ),
    {
      ...denied(
        'foreign admin',
        'PATCH',
        '/v2/stories/:id/external-links/reorder',
        () => `/v2/stories/${ids.story}/external-links/reorder`
      ),
      body: {},
      prepare() {
        this.body = { linkIds: [ids.link] };
        return `/v2/stories/${ids.story}/external-links/reorder`;
      },
    },
    denied(
      'foreign admin',
      'DELETE',
      '/v2/stories/:id/external-links/:linkId',
      () => `/v2/stories/${ids.story}/external-links/${ids.link}`
    ),
    denied(
      'foreign admin',
      'PATCH',
      '/v2/users/:id',
      () => `/v2/users/${ids.member}`,
      { body: { displayName: 'Changed' } }
    ),
    denied(
      'foreign admin',
      'GET',
      '/v2/users/:id/sessions',
      () => `/v2/users/${ids.member}/sessions`
    ),
    denied(
      'foreign admin',
      'DELETE',
      '/v2/users/:id/sessions/:handle',
      () => `/v2/users/${ids.member}/sessions/${memberSession}`
    ),
    denied(
      'foreign admin',
      'GET',
      '/v2/media/:id/metadata',
      () => `/v2/media/${files.attached}/metadata`
    ),
    denied(
      'foreign admin',
      'DELETE',
      '/v2/stories/:id',
      () => `/v2/stories/${ids.story}`
    ),
    denied(
      'foreign admin',
      'DELETE',
      '/v2/attachments/:id',
      () => `/v2/attachments/${ids.attachment}`
    ),
    ...(['attached', 'loose'] as const).map((which) => ({
      ...denied(
        'foreign admin',
        'DELETE',
        '/v2/media/:id',
        () => `/v2/media/${files[which]}`
      ),
      name: `foreign admin is refused deleting the ${which} file`,
    })),
    ...moveUploader('foreign', 'uploader now in the other community'),
    denied(
      'uploader',
      'POST',
      '/v2/media/uploads/:id/parts/presign',
      () => `/v2/media/uploads/${upload}/parts/presign`
    ),
    denied(
      'uploader',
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
      'uploader',
      'POST',
      '/v2/media/uploads/:id/complete',
      () => `/v2/media/uploads/${upload}/complete`,
      { body: { parts: [{ partNumber: 1, etag: 'qa' }] } }
    ),
    denied(
      'uploader',
      'DELETE',
      '/v2/media/uploads/:id',
      () => `/v2/media/uploads/${upload}`
    ),
    denied(
      'foreign admin',
      'DELETE',
      '/v2/media/uploads/:id',
      () => `/v2/media/uploads/${upload}`
    ),
    {
      name: 'the stored upload session is unchanged',
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: async () => {
        if ((await readSession()) !== storedSession)
          throw new Error('A refused request changed the upload session');
      },
    },
    ...moveUploader('owner', 'uploader back in the owner community'),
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
    unchanged(
      'story, its relations and its link',
      '/v2/stories/:id',
      () => `/v2/stories/${ids.story}`,
      (body) => {
        const story = data<{
          title: string;
          places: { id: number }[];
          speakers: { id: number }[];
          externalMediaLinks: { id: number; url: string }[];
        }>(body);
        return (
          story.title === 'QA tenant story' &&
          story.places.map((p) => p.id).join() === String(ids.storyPlace) &&
          story.speakers.map((p) => p.id).join() === String(ids.storySpeaker) &&
          story.externalMediaLinks.map((l) => `${l.id} ${l.url}`).join() ===
            `${ids.link} https://video.example.test/qa/tenant`
        );
      }
    ),
    unchanged(
      'member account',
      '/v2/users/:id',
      () => `/v2/users/${ids.member}`,
      (body) => {
        const user = data<{ id: number; displayName: string | null }>(body);
        return user.id === ids.member && user.displayName !== 'Changed';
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
      ...as('uploader'),
    },
    {
      name: 'uploader aborts the upload session',
      method: 'DELETE',
      path: '/v2/media/uploads/:id',
      expected: 204,
      prepare: () => `/v2/media/uploads/${upload}`,
      ...as('uploader'),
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
