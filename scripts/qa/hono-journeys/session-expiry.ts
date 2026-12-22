/**
 * Session expiry as a user meets it (WF-06): the stored session row is aged,
 * then both a read and a write are refused until the user logs in again. A
 * session close to its idle deadline is renewed by use.
 */
import { eq } from 'drizzle-orm';
import { tablesFor } from '../../../src/db/dialect.js';
import { STANDARD_SESSION_IDLE_MS } from '../../../src/shared/auth-policy.js';
import type { Journey, Step } from '../runner.js';
import {
  journeyEmail,
  loginSteps,
  seedJourneyCommunity,
  type HonoJourneyContext,
} from './context.js';

const SLUG = 'qa-expiry';

export function sessionExpiryJourney(context: HonoJourneyContext): Journey {
  const { db } = context;
  const { sessions, users } = tablesFor(db);
  const email = journeyEmail(SLUG, 'member');
  let userId = 0;

  const age = async (patch: {
    expiresAt?: number;
    idleExpiresAt?: number;
    absoluteExpiresAt?: number;
  }) => {
    const touched = await db
      .update(sessions)
      .set(patch)
      .where(eq(sessions.userId, userId))
      .returning({ id: sessions.id });
    if (touched.length === 0) throw new Error('No session row to age');
  };

  const login = (label: string): Step[] =>
    loginSteps(context, email, 'member', label, '203.0.113.241');

  const expiry = (
    kind: 'idle' | 'absolute',
    patch: () => Parameters<typeof age>[0]
  ): Step[] => [
    {
      name: `${kind}-expired session is refused a read`,
      method: 'GET',
      path: '/v2/auth/me',
      expected: 401,
      useSavedCookie: 'member',
      prepare: () => age(patch()),
    },
    {
      name: `${kind}-expired session is refused a write`,
      method: 'PATCH',
      path: '/v2/auth/me',
      expected: 401,
      useSavedCookie: 'member',
      body: { displayName: 'Written after expiry' },
    },
    ...login(`member after ${kind} expiry`),
    {
      name: `the refused write of the ${kind}-expired session left no trace`,
      method: 'GET',
      path: '/v2/auth/me',
      expected: 200,
      useSavedCookie: 'member',
      check: (body) =>
        (body as { user?: { displayName?: unknown } }).user?.displayName !==
        'Written after expiry',
    },
  ];

  const past = () => Date.now() - 1000;
  const steps: Step[] = [
    {
      name: 'seed the expiry community',
      method: 'GET',
      path: '/health',
      expected: 200,
      prepare: async () => {
        await seedJourneyCommunity(context, SLUG, ['member']);
        const [row] = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, email));
        userId = row.id;
      },
    },
    ...login('expiry member'),
    // Only the column under test: the legacy and absolute ones stay live.
    ...expiry('idle', () => ({ idleExpiresAt: past() })),
    ...expiry('absolute', () => ({ absoluteExpiresAt: past() })),
    {
      name: 'a session near its idle deadline still works',
      method: 'GET',
      path: '/v2/auth/me',
      expected: 200,
      useSavedCookie: 'member',
      prepare: () => {
        const soon = Date.now() + 60_000;
        return age({ expiresAt: soon, idleExpiresAt: soon });
      },
    },
    {
      name: 'using it renewed the idle deadline',
      method: 'GET',
      path: '/v2/auth/me',
      expected: 200,
      useSavedCookie: 'member',
      prepare: async () => {
        const rows: { idleExpiresAt: number | null }[] = await db
          .select({ idleExpiresAt: sessions.idleExpiresAt })
          .from(sessions)
          .where(eq(sessions.userId, userId));
        // Only the session just used may move: far beyond the 60 seconds left
        // above, a full idle window again.
        const renewed = rows.filter(
          (row) =>
            Number(row.idleExpiresAt) >
            Date.now() + STANDARD_SESSION_IDLE_MS - 60_000
        );
        if (renewed.length !== 1)
          throw new Error('Session idle deadline was not renewed');
      },
    },
  ];
  return { persona: 'session_expiry', steps };
}
