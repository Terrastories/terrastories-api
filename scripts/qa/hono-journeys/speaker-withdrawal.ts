/**
 * Speaker consent withdrawal (WF-05, SPEC-V2 Appendix A.4): an editor
 * withdraws a speaker of a published story. Anonymous visitors, the viewer
 * and the member lose the speaker, the interviewer relation and the photo
 * bytes at once, while the story itself stays readable; the editor still
 * manages the record. Reactivation restores every view.
 *
 * The photo is also attached to the story as ordinary media, so the refusal
 * cannot depend on the speaker relation alone.
 */
import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { tablesFor } from '../../../src/db/dialect.js';
import type { Journey, Step } from '../runner.js';
import {
  journeyEmail,
  loginSteps,
  seedJourneyCommunity,
  type HonoJourneyContext,
} from './context.js';

const SLUG = 'qa-withdrawal';
const FOREIGN = 'qa-withdrawal-foreign';
const SPEAKER = 'QA withdrawal speaker';

/** Seeded names, for the content-free log assertion (#191). */
export const WITHDRAWAL_CULTURAL_STRINGS: readonly string[] = [
  'QA withdrawal place',
  SPEAKER,
  'QA withdrawal story',
];

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

interface SpeakerView {
  id: number;
  photo: { fileId: string } | null;
  status?: string;
}

interface StoryView {
  id: number;
  speakers: SpeakerView[];
  interviewer: SpeakerView | null;
  attachments: { fileId: string }[];
}

const data = <T>(body: unknown): T => (body as { data: T }).data;
const total = (body: unknown): number =>
  (body as { meta: { total: number } }).meta.total;
const notFound = (body: unknown): boolean =>
  (body as { error?: unknown }).error === 'Not found';

export function speakerWithdrawalJourney(context: HonoJourneyContext): Journey {
  const { db } = context;
  const { auditEntries } = tablesFor(db);
  let communityId = 0;
  let editorId = 0;
  let placeId = 0;
  let speakerId = 0;
  let storyId = 0;
  let photoId = '';

  const as = (cookie: string) => ({ useSavedCookie: cookie });
  const audiences = [
    {
      who: 'anonymous',
      auth: { headers: { cookie: '' } },
      prefix: `/v2/public/communities/${SLUG}`,
      pattern: '/v2/public/communities/:slug',
      media: '/v2/public/communities/:slug/media/:fileId',
    },
    ...(['viewer', 'member'] as const).map((role) => ({
      who: role,
      auth: as(role),
      prefix: '/v2',
      pattern: '/v2',
      media: '/v2/media/:id',
    })),
  ];

  /** One speaker as this reader must see it; only editors see a status. */
  const isSpeaker = (view: SpeakerView | null, status?: string): boolean =>
    view?.id === speakerId &&
    view.photo?.fileId === photoId &&
    (status === undefined ? !('status' in view) : view.status === status);

  const storyShows = (body: unknown, status?: string): boolean => {
    const story = data<StoryView>(body);
    return (
      story.id === storyId &&
      story.speakers.length === 1 &&
      isSpeaker(story.speakers[0]!, status) &&
      isSpeaker(story.interviewer, status) &&
      story.attachments.some(({ fileId }) => fileId === photoId)
    );
  };

  const storyHides = (body: unknown): boolean => {
    const story = data<StoryView>(body);
    return (
      story.id === storyId &&
      story.speakers.length === 0 &&
      story.interviewer === null &&
      story.attachments.length === 0
    );
  };

  const photoSteps = (
    who: string,
    pattern: string,
    path: () => string,
    auth: Pick<Step, 'headers' | 'useSavedCookie'>,
    served: boolean
  ): Step[] =>
    [undefined, 'bytes=8-19'].map((range): Step => ({
      name: `${who} ${served ? 'reads' : 'is refused'} ${range ? 'a range of ' : ''}the photo`,
      method: 'GET',
      path: pattern,
      expected: served ? (range ? 206 : 200) : 404,
      prepare: path,
      ...auth,
      headers: { ...auth.headers, ...(range ? { range } : {}) },
      // Nothing may keep serving the photo from a cache after withdrawal.
      checkHeaders: (headers) => headers.get('cache-control') === 'no-store',
    }));

  /** What anonymous, viewer and member see while the speaker is (in)active. */
  const audienceSteps = (when: string, visible: boolean): Step[] =>
    audiences.flatMap(({ who, auth, prefix, pattern, media }): Step[] => [
      {
        name: `${who} ${visible ? 'reads' : 'loses'} the speaker (${when})`,
        method: 'GET',
        path: `${pattern}/speakers/:id`,
        expected: visible ? 200 : 404,
        prepare: () => `${prefix}/speakers/${speakerId}`,
        ...auth,
        check: (body) =>
          visible ? isSpeaker(data<SpeakerView>(body)) : notFound(body),
      },
      {
        name: `${who} speaker list counts the speaker ${visible ? 'in' : 'out'} (${when})`,
        method: 'GET',
        path: `${pattern}/speakers`,
        expected: 200,
        prepare: () => `${prefix}/speakers`,
        ...auth,
        check: (body) =>
          total(body) === (visible ? 1 : 0) &&
          data<unknown[]>(body).length === (visible ? 1 : 0),
      },
      {
        name: `${who} reads the story ${visible ? 'with' : 'without'} the speaker (${when})`,
        method: 'GET',
        path: `${pattern}/stories/:id`,
        expected: 200,
        prepare: () => `${prefix}/stories/${storyId}`,
        ...auth,
        check: visible ? (body) => storyShows(body) : storyHides,
      },
      {
        name: `${who} speaker filter ${visible ? 'finds' : 'confirms nothing about'} the story (${when})`,
        method: 'GET',
        path: `${pattern}/stories`,
        expected: 200,
        prepare: () => `${prefix}/stories?speaker=${speakerId}`,
        ...auth,
        check: (body) => total(body) === (visible ? 1 : 0),
      },
      ...photoSteps(
        `${who} (${when})`,
        media,
        () => `${prefix}/media/${photoId}`,
        auth,
        visible
      ),
    ]);

  const exploreStep = (when: string, visible: boolean): Step => ({
    // Explore lists only stories with a visible place and a visible speaker.
    name: `explore ${visible ? 'lists' : 'drops'} the story of the speaker (${when})`,
    method: 'GET',
    path: '/explore/communities/:slug/stories',
    expected: 200,
    prepare: () => `/explore/communities/${SLUG}/stories`,
    headers: { cookie: '' },
    check: (body) =>
      total(body) === (visible ? 1 : 0) &&
      JSON.stringify(body).includes(SPEAKER) === false,
  });

  const setStatus = (
    name: string,
    status: 'active' | 'inactive',
    expected: number,
    auth: Pick<Step, 'headers' | 'useSavedCookie'>
  ): Step => ({
    name,
    method: 'PATCH',
    path: '/v2/speakers/:id',
    expected,
    prepare: () => `/v2/speakers/${speakerId}`,
    ...auth,
    body: { status },
    ...(expected === 200
      ? {
          check: (body: unknown) => isSpeaker(data<SpeakerView>(body), status),
        }
      : {}),
  });

  const editorSteps = (status: 'active' | 'inactive'): Step[] => [
    {
      name: `editor manages the ${status} speaker`,
      method: 'GET',
      path: '/v2/speakers/:id',
      expected: 200,
      prepare: () => `/v2/speakers/${speakerId}`,
      ...as('editor'),
      check: (body) => isSpeaker(data<SpeakerView>(body), status),
    },
    {
      name: `editor story keeps the ${status} speaker relation`,
      method: 'GET',
      path: '/v2/stories/:id',
      expected: 200,
      prepare: () => `/v2/stories/${storyId}`,
      ...as('editor'),
      check: (body) => storyShows(body, status),
    },
    ...photoSteps(
      `editor (${status})`,
      '/v2/media/:id',
      () => `/v2/media/${photoId}`,
      as('editor'),
      true
    ),
  ];

  /** Exact status trail: one entry per real change, ids and outcome only. */
  const assertAudits = async (actions: readonly string[]): Promise<void> => {
    const rows = await db
      .select()
      .from(auditEntries)
      .where(
        and(
          eq(auditEntries.communityId, communityId),
          eq(auditEntries.resourceType, 'speaker')
        )
      )
      .orderBy(asc(auditEntries.id));
    const trail = rows.map((row) =>
      [row.action, row.outcome, row.actorId, String(row.resourceIds)].join()
    );
    const wanted = actions.map((action) =>
      [action, 'success', editorId, String([speakerId])].join()
    );
    if (trail.join('|') !== wanted.join('|'))
      throw new Error('Unexpected speaker status audit trail');
    if (JSON.stringify(rows).includes(SPEAKER))
      throw new Error('Speaker audit entry carries the name');
  };

  const steps: Step[] = [
    {
      name: 'seed the withdrawal communities',
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: async () => {
        const own = await seedJourneyCommunity(context, SLUG, [
          'editor',
          'viewer',
          'member',
        ]);
        communityId = own.communityId;
        editorId = own.userIds.editor;
        await seedJourneyCommunity(context, FOREIGN, ['editor']);
      },
    },
    ...(['editor', 'viewer', 'member'] as const).flatMap((role, i) =>
      loginSteps(
        context,
        journeyEmail(SLUG, role),
        role,
        `withdrawal ${role}`,
        `198.51.100.${61 + i}`
      )
    ),
    ...loginSteps(
      context,
      journeyEmail(FOREIGN, 'editor'),
      'foreign',
      'withdrawal foreign editor',
      '198.51.100.64'
    ),
    {
      name: 'editor creates the withdrawal place',
      method: 'POST',
      path: '/v2/places',
      expected: 201,
      ...as('editor'),
      body: { name: 'QA withdrawal place', latitude: -3.5, longitude: -60.5 },
      check: (body) => (placeId = data<{ id: number }>(body).id) > 0,
    },
    {
      name: 'editor creates the speaker, active by default',
      method: 'POST',
      path: '/v2/speakers',
      expected: 201,
      ...as('editor'),
      body: { name: SPEAKER },
      check: (body) => {
        const created = data<SpeakerView>(body);
        speakerId = created.id;
        return created.status === 'active';
      },
    },
    {
      name: 'editor publishes a story told by the speaker',
      method: 'POST',
      path: '/v2/stories',
      expected: 201,
      ...as('editor'),
      body: {},
      prepare() {
        this.body = {
          title: 'QA withdrawal story',
          visibility: 'public',
          placeIds: [placeId],
          speakerIds: [speakerId],
          interviewerId: speakerId,
        };
      },
      check: (body) => (storyId = data<{ id: number }>(body).id) > 0,
    },
    {
      name: 'editor uploads the speaker photo',
      method: 'POST',
      path: '/v2/media?filename=qa-withdrawal.png',
      expected: 201,
      ...as('editor'),
      rawBody: PNG,
      headers: {
        'content-type': 'image/png',
        'content-length': String(PNG.byteLength),
        'x-content-sha256': createHash('sha256').update(PNG).digest('hex'),
      },
      check: (body) => {
        photoId = data<{ id: string }>(body).id;
        return typeof photoId === 'string';
      },
    },
    ...(['speaker', 'story'] as const).map((ownerType): Step => ({
      name: `editor attaches the photo to the ${ownerType}`,
      method: 'POST',
      path: '/v2/attachments',
      expected: 201,
      ...as('editor'),
      body: {},
      prepare() {
        this.body = {
          fileId: photoId,
          ownerType,
          ownerId: ownerType === 'speaker' ? speakerId : storyId,
          role: ownerType === 'speaker' ? 'speaker_photo' : 'story_media',
        };
      },
    })),
    ...audienceSteps('before withdrawal', true),
    exploreStep('before withdrawal', true),
    setStatus('anonymous cannot withdraw', 'inactive', 401, {
      headers: { cookie: '' },
    }),
    setStatus('viewer cannot withdraw', 'inactive', 403, as('viewer')),
    setStatus('member cannot withdraw', 'inactive', 403, as('member')),
    setStatus(
      'an editor of another community cannot withdraw',
      'inactive',
      404,
      as('foreign')
    ),
    ...editorSteps('active'),
    setStatus('editor withdraws the speaker', 'inactive', 200, as('editor')),
    setStatus(
      'repeating the withdrawal changes nothing',
      'inactive',
      200,
      as('editor')
    ),
    ...audienceSteps('withdrawn', false),
    exploreStep('withdrawn', false),
    setStatus('member cannot reactivate', 'active', 403, as('member')),
    setStatus(
      'an editor of another community cannot reactivate',
      'active',
      404,
      as('foreign')
    ),
    ...editorSteps('inactive'),
    setStatus('editor reactivates the speaker', 'active', 200, as('editor')),
    ...audienceSteps('reactivated', true),
    exploreStep('reactivated', true),
    ...editorSteps('active'),
    {
      name: 'the audit trail holds one entry per change',
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: () =>
        assertAudits(['speaker.status.inactive', 'speaker.status.active']),
    },
  ];
  return { persona: 'speaker_withdrawal', steps };
}
