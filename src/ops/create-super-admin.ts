/**
 * Operator creation of a null-community `super_admin` (SPEC-V2 §4, §7) for an
 * installation that has none. No password passes through here: the account is
 * created code-only and receives one `admin_issued` LoginCode, redeemed
 * through the normal POST /v2/auth/recovery/redeem flow.
 *
 * Works on PostgreSQL and SQLite; D1 has a documented SQL procedure
 * (docs/SUPER-ADMIN-SETUP.md).
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { dialectOf, tablesFor } from '../db/dialect.js';
import { writeAuditEntry } from '../repositories/audit-entry.repository.js';
import { UserManagementRepository } from '../repositories/user-management.repository.js';
import { sha256Hex, toBase64Url, toHex } from '../shared/auth-crypto.js';
import {
  ADMIN_ISSUED_CODE_TTL_MS,
  LOGIN_CODE_ENTROPY_BYTES,
} from '../shared/auth-policy.js';
import { deriveUserIdentityColumns } from '../shared/utils/derived-columns.js';

export const SuperAdminInputSchema = z.object({
  username: z.string().trim().min(1).max(254),
  email: z.string().trim().email().max(254).nullable(),
  displayName: z.string().trim().min(1).max(255).nullable(),
});
export type SuperAdminInput = z.input<typeof SuperAdminInputSchema>;

/** A refusal whose message is safe to print: it carries no stored data. */
export class SuperAdminRefusal extends Error {}

export interface CreateSuperAdminResult {
  outcome: 'created' | 'code_reissued';
  userId: number;
  code: string;
  expiresAt: Date;
}

// Drizzle's per-dialect executors expose incompatible TS overloads.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Executor = any;

/**
 * Run inside one write transaction (the caller opens it). On PostgreSQL the
 * advisory locks serialise concurrent runs and concurrent identity writers.
 */
export async function createSuperAdmin(
  tx: Executor,
  rawInput: SuperAdminInput,
  now: Date = new Date()
): Promise<CreateSuperAdminResult> {
  const parsed = SuperAdminInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.'));
    throw new SuperAdminRefusal(`Invalid input: ${fields.join(', ')}`);
  }
  const { username, email, displayName } = parsed.data;
  const identity = deriveUserIdentityColumns({ email, username });
  const usernameNormalized = identity.usernameNormalized as string;
  const emailNormalized = identity.emailNormalized ?? null;

  if (dialectOf(tx) === 'postgresql') {
    const identifiers = [
      ...new Set(
        [usernameNormalized, emailNormalized].filter(
          (value): value is string => value !== null
        )
      ),
    ].sort();
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('super_admin:create'))`
    );
    for (const identifier of identifiers) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('identity:' || ${identifier}))`
      );
    }
  }

  const { users, loginCodes } = tablesFor(tx);
  const superAdmins = tx
    .select({
      id: users.id,
      usernameNormalized: users.usernameNormalized,
      communityId: users.communityId,
      isActive: users.isActive,
      passwordVerifier: users.passwordVerifier,
    })
    .from(users)
    .where(eq(users.role, 'super_admin'))
    .limit(2);
  // PostgreSQL: hold the account row, as code redemption does, so a redemption
  // cannot commit between these checks and the replacement code. SQLite's
  // write transaction already excludes it.
  const existing = await (dialectOf(tx) === 'postgresql'
    ? superAdmins.for('update')
    : superAdmins);

  const nowMs = now.getTime();
  let userId: number;
  let outcome: CreateSuperAdminResult['outcome'];
  if (existing.length === 0) {
    const collided = await new UserManagementRepository(
      tx
    ).hasIdentityCollision({
      communityId: null,
      usernameNormalized,
      emailNormalized: emailNormalized ?? undefined,
    });
    if (collided) {
      throw new SuperAdminRefusal(
        'The username or email is already used by another account'
      );
    }
    const [row] = await tx
      .insert(users)
      .values({
        username,
        usernameNormalized,
        email,
        emailNormalized,
        displayName,
        // NOT NULL legacy column that V2 never verifies.
        passwordHash: toHex(crypto.getRandomValues(new Uint8Array(32))),
        firstName: '',
        lastName: '',
        role: 'super_admin',
        communityId: null,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: users.id });
    userId = Number(row.id);
    outcome = 'created';
  } else {
    // Only an account this procedure created (it holds a setup code: an
    // `admin_issued` code with no issuer) and nobody has ever entered may get a
    // replacement. Anything else is a takeover.
    const [only] = existing;
    const codes: {
      purpose: string;
      createdBy: number | null;
      usedAt: number | null;
    }[] = await tx
      .select({
        purpose: loginCodes.purpose,
        createdBy: loginCodes.createdBy,
        usedAt: loginCodes.usedAt,
      })
      .from(loginCodes)
      .where(eq(loginCodes.userId, only.id));
    if (
      existing.length !== 1 ||
      only.usernameNormalized !== usernameNormalized ||
      only.communityId !== null ||
      !only.isActive ||
      only.passwordVerifier !== null ||
      codes.some((row) => row.usedAt !== null) ||
      !codes.some(
        (row) => row.purpose === 'admin_issued' && row.createdBy === null
      )
    ) {
      throw new SuperAdminRefusal(
        'A super_admin already exists; this command does not add or take over one'
      );
    }
    userId = Number(only.id);
    outcome = 'code_reissued';
    await tx
      .update(loginCodes)
      .set({ supersededAt: nowMs })
      .where(
        and(eq(loginCodes.userId, userId), isNull(loginCodes.supersededAt))
      );
  }

  const code = toBase64Url(
    crypto.getRandomValues(new Uint8Array(LOGIN_CODE_ENTROPY_BYTES))
  );
  const expiresAt = nowMs + ADMIN_ISSUED_CODE_TTL_MS;
  await tx.insert(loginCodes).values({
    communityId: null,
    userId,
    purpose: 'admin_issued',
    codeHash: await sha256Hex(code),
    createdBy: null,
    createdAt: nowMs,
    expiresAt,
  });
  await writeAuditEntry(
    tx,
    {
      communityId: null,
      actorId: null,
      action:
        outcome === 'created'
          ? 'system.super_admin_create'
          : 'system.super_admin_code_reissue',
      resourceType: 'super_admin',
      resourceIds: [userId],
      outcome: 'success',
      ipAddress: null,
      userAgent: null,
    },
    now
  );
  return { outcome, userId, code, expiresAt: new Date(expiresAt) };
}
