/**
 * Shared seeding for the persona journeys that live outside hono-fixture.ts.
 * Each journey owns its community and accounts, created by its first step, so
 * the exact public counts and lists pinned by the earlier journeys never move.
 */
import { tablesFor } from '../../../src/db/dialect.js';
import { deriveUserIdentityColumns } from '../../../src/shared/utils/derived-columns.js';
import type { WidenedQaDatabase } from '../qa-database.js';
import type { Step } from '../runner.js';

export interface HonoJourneyContext {
  db: WidenedQaDatabase;
  /** The seeded password-verifier columns every persona account shares. */
  verifier: {
    passwordHash: string;
    passwordAlgorithm: string;
    passwordSalt: string;
    passwordParams: string;
    passwordVerifier: string;
  };
  derivedKey: string;
}

export type JourneyRole = 'viewer' | 'member' | 'editor' | 'admin';

export async function seedJourneyCommunity<Role extends JourneyRole>(
  context: HonoJourneyContext,
  slug: string,
  roles: readonly Role[]
): Promise<{ communityId: number; userIds: Record<Role, number> }> {
  const { communities, loginCodes, users } = tablesFor(context.db);
  // PostgreSQL deliberately has no database default for these columns.
  const now = new Date();
  const [community] = await context.db
    .insert(communities)
    .values({
      name: `QA journey community ${slug}`,
      slug,
      publicStories: true,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const userIds = {} as Record<Role, number>;
  for (const role of roles) {
    const email = journeyEmail(slug, role);
    const [user] = await context.db
      .insert(users)
      .values({
        email,
        ...deriveUserIdentityColumns({ email }),
        ...context.verifier,
        firstName: 'QA',
        lastName: 'Journey',
        role,
        communityId: community.id,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    userIds[role] = user.id;
    // Some served apps gate an administrator who holds no recovery code.
    if (role === 'admin')
      await context.db.insert(loginCodes).values({
        communityId: community.id,
        userId: user.id,
        purpose: 'recovery',
        codeHash: `seeded-recovery-journey-${user.id}`,
        createdBy: user.id,
        createdAt: now.getTime(),
      });
  }
  return { communityId: community.id, userIds };
}

export const journeyEmail = (slug: string, role: JourneyRole): string =>
  `${slug}-${role}@example.test`;

/**
 * Log an account in and keep its cookie under `saveAs`. The login carries no
 * cookie, so it never rotates away another persona's saved session.
 */
export function loginSteps(
  context: HonoJourneyContext,
  email: string,
  saveAs: string,
  label: string,
  ip: string
): Step[] {
  return [
    {
      name: `${label} logs in`,
      method: 'POST',
      path: '/v2/auth/login',
      expected: 200,
      headers: { cookie: '', 'cf-connecting-ip': ip, 'x-forwarded-for': ip },
      body: { identifier: email, derivedKey: context.derivedKey },
    },
    {
      name: `${label} session is live`,
      method: 'GET',
      path: '/v2/auth/me',
      expected: 200,
      saveCookieAs: saveAs,
      check: (body) =>
        (body as { user?: { email?: unknown } }).user?.email === email,
    },
  ];
}
