/**
 * One piece of content from upload to deletion (WF-03, WF-04): an editor
 * uploads image, audio and video, attaches them to a story, publishes it;
 * anonymous visitors, a viewer and a member read the exact bytes (whole and
 * by Range); the story is restricted and the bytes are refused to everyone
 * who lost access; the story is deleted and the bytes are gone.
 */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { tablesFor } from '../../../src/db/dialect.js';
import type { Journey, Step } from '../runner.js';
import {
  journeyEmail,
  loginSteps,
  seedJourneyCommunity,
  type HonoJourneyContext,
} from './context.js';

const SLUG = 'qa-lifecycle';

/** Seeded names, for the content-free log assertion (#191). */
export const LIFECYCLE_CULTURAL_STRINGS: readonly string[] = [
  'QA lifecycle place',
  'QA lifecycle speaker',
  'QA lifecycle story',
];

const withPayload = (header: readonly number[], label: string): Uint8Array =>
  Uint8Array.from([...header, ...new TextEncoder().encode(label)]);

// prettier-ignore
const pngHeader = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
];
// prettier-ignore
const wavHeader = [
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
  0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x40, 0x1f, 0x00, 0x00, 0x40, 0x1f, 0x00, 0x00, 0x01, 0x00, 0x08, 0x00,
  0x64, 0x61, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00,
];
// prettier-ignore
const mp4Header = [
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
  0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
];

interface Media {
  kind: 'image' | 'audio' | 'video';
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

const MEDIA: readonly Media[] = [
  {
    kind: 'image',
    filename: 'qa-lifecycle.png',
    contentType: 'image/png',
    bytes: withPayload(pngHeader, 'qa lifecycle image payload'),
  },
  {
    kind: 'audio',
    filename: 'qa-lifecycle.wav',
    contentType: 'audio/wav',
    bytes: withPayload(wavHeader, 'qa lifecycle audio payload'),
  },
  {
    kind: 'video',
    filename: 'qa-lifecycle.mp4',
    contentType: 'video/mp4',
    bytes: withPayload(mp4Header, 'qa lifecycle video payload'),
  },
];

const sameBytes = (actual: Uint8Array, wanted: Uint8Array): boolean =>
  actual.byteLength === wanted.byteLength &&
  actual.every((byte, i) => byte === wanted[i]);

const notFound = (body: unknown): boolean =>
  (body as { error?: unknown }).error === 'Not found';

const dataId = (body: unknown): unknown =>
  (body as { data?: { id?: unknown } }).data?.id;

const attachedFileIds = (body: unknown): string =>
  (
    (body as { data?: { attachments?: { fileId: string }[] } }).data
      ?.attachments ?? []
  )
    .map((attachment) => attachment.fileId)
    .sort()
    .join(',');

export function contentLifecycleJourney(
  context: HonoJourneyContext & {
    hasMedia: (key: string) => Promise<boolean>;
  }
): Journey {
  const { db, hasMedia } = context;
  const { files } = tablesFor(db);
  const fileIds: Record<string, string> = {};
  const storageKeys: string[] = [];
  let storyId = 0;
  let placeId = 0;
  let speakerId = 0;
  const storyBody = { title: 'QA lifecycle story', visibility: 'editors' };

  const attachedIds = () => Object.values(fileIds).sort().join(',');
  const as = (cookie: string) => ({ useSavedCookie: cookie });
  const anonymous = () => ({ headers: { cookie: '' } });

  const contentPaths = (prefix: string) => [
    { label: 'story', path: () => `${prefix}/stories/${storyId}` },
    { label: 'place', path: () => `${prefix}/places/${placeId}` },
    { label: 'speaker', path: () => `${prefix}/speakers/${speakerId}` },
  ];
  const publicPaths = contentPaths(`/v2/public/communities/${SLUG}`);
  const sessionPaths = contentPaths('/v2');

  /** Whole-file and ranged reads of every medium through one surface. */
  const readSteps = (
    who: string,
    pattern: string,
    pathFor: (fileId: string) => string,
    auth: Pick<Step, 'headers' | 'useSavedCookie'>
  ): Step[] =>
    MEDIA.flatMap((media): Step[] => {
      const prepare = () => pathFor(fileIds[media.kind]!);
      const end = media.bytes.byteLength - 1;
      return [
        {
          name: `${who} reads the exact ${media.kind} bytes`,
          method: 'GET',
          path: pattern,
          expected: 200,
          prepare,
          ...auth,
          checkHeaders: (headers) =>
            headers.get('content-type') === media.contentType,
          checkBytes: (bytes) => sameBytes(bytes, media.bytes),
        },
        {
          name: `${who} plays a range of the ${media.kind}`,
          method: 'GET',
          path: pattern,
          expected: 206,
          prepare,
          ...auth,
          headers: { ...auth.headers, range: 'bytes=8-19' },
          checkHeaders: (headers) =>
            headers.get('content-type') === media.contentType &&
            headers.get('content-range') === `bytes 8-19/${end + 1}`,
          checkBytes: (bytes) => sameBytes(bytes, media.bytes.subarray(8, 20)),
        },
      ];
    });

  const deniedMediaSteps = (
    who: string,
    pattern: string,
    pathFor: (fileId: string) => string,
    auth: Pick<Step, 'headers' | 'useSavedCookie'>,
    expected: 401 | 404 = 404
  ): Step[] =>
    MEDIA.flatMap((media): Step[] => {
      const whole: Step = {
        name: `${who} is refused the ${media.kind} bytes`,
        method: 'GET',
        path: pattern,
        expected,
        prepare: () => pathFor(fileIds[media.kind]!),
        ...auth,
      };
      return [
        whole,
        {
          ...whole,
          name: `${who} is refused a range of the ${media.kind}`,
          headers: { ...auth.headers, range: 'bytes=8-19' },
        },
      ];
    });

  const publicMedia = (fileId: string) =>
    `/v2/public/communities/${SLUG}/media/${fileId}`;
  const exploreMedia = (fileId: string) => `/explore/media/${fileId}`;
  const sessionMedia = (fileId: string) => `/v2/media/${fileId}`;
  const PUBLIC_MEDIA = '/v2/public/communities/:slug/media/:fileId';

  /** Every surface refuses the media: nobody but an editor may see it. */
  const deniedToAudience = (when: string): Step[] => [
    ...deniedMediaSteps(
      `anonymous (${when}, public)`,
      PUBLIC_MEDIA,
      publicMedia,
      anonymous()
    ),
    ...deniedMediaSteps(
      `anonymous (${when}, explore)`,
      '/explore/media/:fileId',
      exploreMedia,
      anonymous()
    ),
    ...deniedMediaSteps(
      `anonymous (${when}, authenticated route)`,
      '/v2/media/:id',
      sessionMedia,
      anonymous(),
      401
    ),
    ...(['viewer', 'member'] as const).flatMap((role) =>
      deniedMediaSteps(
        `${role} (${when})`,
        '/v2/media/:id',
        sessionMedia,
        as(role)
      )
    ),
  ];

  const steps: Step[] = [
    {
      name: 'seed the lifecycle community',
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: async () => {
        await seedJourneyCommunity(context, SLUG, [
          'editor',
          'viewer',
          'member',
        ]);
      },
    },
    ...(['editor', 'viewer', 'member'] as const).flatMap((role, i) =>
      loginSteps(
        context,
        journeyEmail(SLUG, role),
        role,
        `lifecycle ${role}`,
        `203.0.113.${231 + i}`
      )
    ),
    {
      name: 'editor creates the place',
      method: 'POST',
      path: '/v2/places',
      expected: 201,
      ...as('editor'),
      body: { name: 'QA lifecycle place', latitude: -3.5, longitude: -60.5 },
      check: (body) => (placeId = Number(dataId(body))) > 0,
    },
    {
      name: 'editor creates the speaker',
      method: 'POST',
      path: '/v2/speakers',
      expected: 201,
      ...as('editor'),
      body: { name: 'QA lifecycle speaker' },
      check: (body) => (speakerId = Number(dataId(body))) > 0,
    },
    {
      name: 'editor creates the unpublished story',
      method: 'POST',
      path: '/v2/stories',
      expected: 201,
      ...as('editor'),
      prepare() {
        this.body = {
          ...storyBody,
          placeIds: [placeId],
          speakerIds: [speakerId],
        };
      },
      body: storyBody,
      check: (body) => (storyId = Number(dataId(body))) > 0,
    },
    ...MEDIA.flatMap((media): Step[] => [
      {
        name: `editor uploads the ${media.kind}`,
        method: 'POST',
        path: `/v2/media?filename=${media.filename}`,
        expected: 201,
        ...as('editor'),
        rawBody: media.bytes,
        headers: {
          'content-type': media.contentType,
          'content-length': String(media.bytes.byteLength),
          'x-content-sha256': createHash('sha256')
            .update(media.bytes)
            .digest('hex'),
        },
        check: (body) => {
          const id = dataId(body);
          if (typeof id !== 'string') return false;
          fileIds[media.kind] = id;
          return true;
        },
      },
      {
        name: `editor attaches the ${media.kind} to the story`,
        method: 'POST',
        path: '/v2/attachments',
        expected: 201,
        ...as('editor'),
        body: {},
        prepare() {
          this.body = {
            fileId: fileIds[media.kind],
            ownerType: 'story',
            ownerId: storyId,
            role: 'story_media',
          };
        },
      },
    ]),
    ...deniedToAudience('before publishing'),
    {
      name: 'editor publishes the story',
      method: 'PATCH',
      path: '/v2/stories/:id',
      expected: 200,
      prepare: () => `/v2/stories/${storyId}`,
      ...as('editor'),
      body: { visibility: 'public' },
      check: (body) =>
        (body as { data?: { visibility?: unknown } }).data?.visibility ===
        'public',
    },
    {
      name: 'anonymous reads the published story with its three media',
      method: 'GET',
      path: '/v2/public/communities/:slug/stories/:storyId',
      expected: 200,
      prepare: () => publicPaths[0]!.path(),
      ...anonymous(),
      check: (body) =>
        dataId(body) === storyId && attachedFileIds(body) === attachedIds(),
    },
    ...publicPaths.slice(1).map(({ label, path }) => ({
      name: `anonymous reads the published ${label}`,
      method: 'GET',
      path: `/v2/public/communities/:slug/${label}s/:id`,
      expected: 200,
      prepare: path,
      ...anonymous(),
    })),
    ...(['viewer', 'member'] as const).map((role) => ({
      name: `${role} reads the published story`,
      method: 'GET',
      path: '/v2/stories/:id',
      expected: 200,
      prepare: () => `/v2/stories/${storyId}`,
      ...as(role),
      check: (body: unknown) => dataId(body) === storyId,
    })),
    ...readSteps('anonymous', PUBLIC_MEDIA, publicMedia, anonymous()),
    ...readSteps('viewer', '/v2/media/:id', sessionMedia, as('viewer')),
    ...readSteps('member', '/v2/media/:id', sessionMedia, as('member')),
    {
      name: 'editor restricts the story to editors',
      method: 'PATCH',
      path: '/v2/stories/:id',
      expected: 200,
      prepare: () => `/v2/stories/${storyId}`,
      ...as('editor'),
      body: { visibility: 'editors' },
      check: (body) =>
        (body as { data?: { visibility?: unknown } }).data?.visibility ===
        'editors',
    },
    ...publicPaths.map(({ label, path }) => ({
      name: `anonymous loses the ${label}`,
      method: 'GET',
      path: `/v2/public/communities/:slug/${label === 'story' ? 'stories' : `${label}s`}/:id`,
      expected: 404,
      prepare: path,
      ...anonymous(),
      check: notFound,
    })),
    ...(['viewer', 'member'] as const).flatMap((role) =>
      sessionPaths.map(({ label, path }) => ({
        name: `${role} loses the ${label}`,
        method: 'GET',
        path: `/v2/${label === 'story' ? 'stories' : `${label}s`}/:id`,
        expected: 404,
        prepare: path,
        ...as(role),
        check: notFound,
      }))
    ),
    ...deniedToAudience('after restriction'),
    ...readSteps(
      'editor after restriction',
      '/v2/media/:id',
      sessionMedia,
      as('editor')
    ),
    {
      name: 'editor republishes the story',
      method: 'PATCH',
      path: '/v2/stories/:id',
      expected: 200,
      prepare: () => `/v2/stories/${storyId}`,
      ...as('editor'),
      body: { visibility: 'public' },
      check: (body) =>
        (body as { data?: { visibility?: unknown } }).data?.visibility ===
        'public',
    },
    {
      name: 'anonymous reads the republished story with its three media',
      method: 'GET',
      path: '/v2/public/communities/:slug/stories/:storyId',
      expected: 200,
      prepare: () => publicPaths[0]!.path(),
      ...anonymous(),
      check: (body) =>
        dataId(body) === storyId && attachedFileIds(body) === attachedIds(),
    },
    ...readSteps(
      'anonymous after republishing',
      PUBLIC_MEDIA,
      publicMedia,
      anonymous()
    ),
    ...publicPaths.slice(1).map(({ label, path }) => ({
      name: `anonymous reads the republished ${label}`,
      method: 'GET',
      path: `/v2/public/communities/:slug/${label}s/:id`,
      expected: 200,
      prepare: path,
      ...anonymous(),
    })),
    ...(['viewer', 'member'] as const).flatMap((role): Step[] => [
      {
        name: `${role} reads the republished story`,
        method: 'GET',
        path: '/v2/stories/:id',
        expected: 200,
        prepare: () => `/v2/stories/${storyId}`,
        ...as(role),
        check: (body) => dataId(body) === storyId,
      },
      ...readSteps(
        `${role} after republishing`,
        '/v2/media/:id',
        sessionMedia,
        as(role)
      ),
    ]),
    {
      name: 'editor deletes the story',
      method: 'DELETE',
      path: '/v2/stories/:id',
      expected: 204,
      prepare: async () => {
        // Remember where the bytes live while the rows still say so.
        for (const fileId of Object.values(fileIds)) {
          const [row] = await db
            .select({ storageKey: files.storageKey, path: files.path })
            .from(files)
            .where(eq(files.id, fileId));
          const key = row?.storageKey ?? row?.path;
          if (!key || !(await hasMedia(key)))
            throw new Error('Expected stored media before deletion');
          storageKeys.push(key);
        }
        return `/v2/stories/${storyId}`;
      },
      ...as('editor'),
    },
    {
      name: 'the stored bytes are gone',
      method: 'GET',
      path: '/v2/stories/:id',
      expected: 404,
      prepare: async () => {
        if (storageKeys.length !== MEDIA.length)
          throw new Error('Storage keys were not recorded');
        for (const key of storageKeys)
          if (await hasMedia(key))
            throw new Error('Deleted media is still stored');
        return `/v2/stories/${storyId}`;
      },
      ...as('editor'),
      check: notFound,
    },
    ...deniedMediaSteps(
      'editor after deletion',
      '/v2/media/:id',
      sessionMedia,
      as('editor')
    ),
    ...deniedToAudience('after deletion'),
    {
      name: 'editor deletes the place',
      method: 'DELETE',
      path: '/v2/places/:id',
      expected: 204,
      prepare: () => `/v2/places/${placeId}`,
      ...as('editor'),
    },
    {
      name: 'editor deletes the speaker',
      method: 'DELETE',
      path: '/v2/speakers/:id',
      expected: 204,
      prepare: () => `/v2/speakers/${speakerId}`,
      ...as('editor'),
    },
    ...sessionPaths.slice(1).map(({ label, path }) => ({
      name: `the deleted ${label} is gone`,
      method: 'GET',
      path: `/v2/${label}s/:id`,
      expected: 404,
      prepare: path,
      ...as('editor'),
      check: notFound,
    })),
  ];
  return { persona: 'content_lifecycle', steps };
}
