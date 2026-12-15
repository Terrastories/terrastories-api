/**
 * Zod wire schemas for the V2 auth surface (SPEC-V2 §6.2, §6.8, §7; route
 * registry §1): prelogin, login, own-profile read/patch and password change.
 * These request schemas were moved verbatim out of `src/hono-app.ts` so the
 * generated OpenAPI document (scripts/openapi/schema-map.ts) and the runtime
 * share one source of truth.
 *
 * Responses never carry credential hashes, verifier material, or raw session
 * tokens (those travel strictly via the HttpOnly `ts_session` cookie).
 * `POST /v2/auth/logout` and `POST /v2/auth/revoke` take no body and answer
 * 204 with no content, so they have no schema here.
 */
import { z } from 'zod';
import {
  ARGON2ID_ALGORITHM,
  DERIVED_KEY_PATTERN,
  RAILS_BCRYPT_ALGORITHM,
  isDerivedKeyOrBcryptHash,
} from '../auth-policy.js';
import { V2_COMMUNITY_ROLES } from '../authorization/sovereignty-policy.js';
import { MAX_DATABASE_ID } from '../types/public.js';

/**
 * A client-derived key as the wire carries it: a 64-hex Argon2id digest, or
 * the bcrypt hash string a wrapped Rails account sends (SPEC-V2 §7 step 4).
 * The wire shape is not the algorithm selector — the stored account decides —
 * so a shape that does not match the account is an ordinary uniform 401 from
 * the service, never a 400 that would reveal the account's algorithm. A value
 * that is neither shape is malformed input and fails here, before resolution,
 * independently of any account.
 */
export const DerivedKeyWireSchema = z
  .string()
  .refine(isDerivedKeyOrBcryptHash, { message: 'Invalid derived key' });

/** POST /v2/auth/prelogin request body. */
export const PreloginRequestSchema = z
  .object({
    identifier: z.string().min(1).max(254),
    communitySlug: z.string().min(1).max(255).optional(),
  })
  .strict();
export type PreloginRequest = z.infer<typeof PreloginRequestSchema>;

/**
 * 200 response of POST /v2/auth/prelogin: the KDF inputs a client needs, for
 * a real account and for the deterministic fake alike (same shape either way).
 */
export const PreloginResponseSchema = z.object({
  algorithm: z.enum([ARGON2ID_ALGORITHM, RAILS_BCRYPT_ALGORITHM]),
  salt: z.string().min(1),
  params: z.union([
    z.object({
      memoryKiB: z.number().int().positive(),
      iterations: z.number().int().positive(),
      parallelism: z.number().int().positive(),
    }),
    z.object({ cost: z.number().int() }),
  ]),
});
export type PreloginResponse = z.infer<typeof PreloginResponseSchema>;

/** POST /v2/auth/login request body (a derived key, never email/password). */
export const LoginRequestSchema = z
  .object({
    identifier: z.string().min(1).max(254),
    communitySlug: z.string().min(1).max(255).optional(),
    derivedKey: DerivedKeyWireSchema,
    upgrade: z
      .object({
        algorithm: z.string().min(1).max(64),
        salt: z.string().min(1).max(128),
        params: z.record(z.string(), z.unknown()),
        // The upgrade material is always the Argon2id digest; the wrapped
        // bcrypt string is the login's own `derivedKey`, never this field.
        derivedKey: z.string().regex(DERIVED_KEY_PATTERN),
      })
      .strict()
      .optional(),
    deviceSession: z.boolean().optional(),
  })
  .strict();
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** The public user projection returned by the auth routes. Never credentials. */
export const PublicUserSchema = z.object({
  id: z.number().int().positive().max(MAX_DATABASE_ID),
  email: z.string().nullable(),
  username: z.string().nullable(),
  displayName: z.string().nullable(),
  role: z.enum(V2_COMMUNITY_ROLES),
  communityId: z.number().int().positive().max(MAX_DATABASE_ID).nullable(),
});
export type PublicUser = z.infer<typeof PublicUserSchema>;

/**
 * Shared success envelope of login, password change, own-profile patch and
 * recovery redemption (`src/hono-app.ts`, `src/routes/auth-recovery.hono.ts`):
 * `{ user }` with the public projection above.
 */
export const AuthUserResponseSchema = z.object({
  user: PublicUserSchema,
});
export type AuthUserResponse = z.infer<typeof AuthUserResponseSchema>;

/** 200 response of GET /v2/auth/me: the public user plus a recovery flag. */
export const AuthMeResponseSchema = z.object({
  user: PublicUserSchema.extend({
    recoveryCodesConfirmed: z.boolean(),
  }),
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

/** PATCH /v2/auth/me request body. */
export const PatchAuthMeRequestSchema = z
  .object({
    displayName: z.string().trim().min(1).max(255).nullable().optional(),
    // Same bounds as the admin edit (src/shared/schemas/users-admin.ts).
    username: z.string().trim().min(1).max(254).optional(),
    email: z.string().trim().email().max(254).optional(),
    // Step-up: required (checked in the service, uniformly) whenever a login
    // identifier changes; ignored for a display-name-only patch.
    currentDerivedKey: DerivedKeyWireSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.displayName !== undefined ||
      value.username !== undefined ||
      value.email !== undefined
  );
export type PatchAuthMeRequest = z.infer<typeof PatchAuthMeRequestSchema>;

/** POST /v2/auth/password request body. */
export const PasswordChangeRequestSchema = z
  .object({
    // A still-wrapped account verifies its bcrypt hash string as the current
    // key; the new material below is always the Argon2id digest.
    currentDerivedKey: DerivedKeyWireSchema,
    algorithm: z.literal(ARGON2ID_ALGORITHM),
    salt: z.string().min(1).max(128),
    params: z.record(z.string(), z.unknown()),
    derivedKey: z.string().regex(DERIVED_KEY_PATTERN),
  })
  .strict();
export type PasswordChangeRequest = z.infer<typeof PasswordChangeRequestSchema>;
