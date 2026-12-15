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
  BCRYPT_HASH_PATTERN,
  DERIVED_KEY_PATTERN,
  PASSWORD_ALGORITHMS,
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
 * independently of any account. The two shapes are spelled as a union of the
 * policy patterns (exactly `isDerivedKeyOrBcryptHash`) rather than a
 * refinement, so the generated OpenAPI schema carries the same patterns.
 */
export const DerivedKeyWireSchema = z.union([
  z.string().regex(DERIVED_KEY_PATTERN),
  z.string().regex(BCRYPT_HASH_PATTERN),
]);

/**
 * The Argon2id parameters object every new verifier write carries. The three
 * fields are required positive integers; the canonical policy values are
 * still enforced by the handlers/services (`isCanonicalArgon2idParams`), so
 * a below-policy object keeps its existing rejection (uniform 401 on login,
 * 400 "Password does not meet requirements" on password change) while a
 * structurally malformed one fails the wire schema with the other 400s.
 */
export const Argon2idParamsWireSchema = z
  .object({
    memoryKiB: z.number().int().positive(),
    iterations: z.number().int().positive(),
    parallelism: z.number().int().positive(),
  })
  .strict();
export type Argon2idParamsWire = z.infer<typeof Argon2idParamsWireSchema>;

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
  algorithm: z.enum(PASSWORD_ALGORITHMS),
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
        params: Argon2idParamsWireSchema,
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

const patchableDisplayName = z.string().trim().min(1).max(255);
// Same bounds as the admin edit (src/shared/schemas/users-admin.ts).
const patchableUsername = z.string().trim().min(1).max(254);
const patchableEmail = z.string().trim().email().max(254);

/**
 * PATCH /v2/auth/me request body. Spelled as a union of the three
 * one-field-required shapes (instead of an all-optional object plus a
 * refinement) so the generated OpenAPI schema rejects `{}` and a
 * step-up-only body exactly as the runtime does. `currentDerivedKey` is the
 * step-up: required (checked in the service, uniformly) whenever a login
 * identifier changes; ignored for a display-name-only patch.
 */
export const PatchAuthMeRequestSchema = z.union([
  z.strictObject({
    displayName: patchableDisplayName.nullable(),
    username: patchableUsername.optional(),
    email: patchableEmail.optional(),
    currentDerivedKey: DerivedKeyWireSchema.optional(),
  }),
  z.strictObject({
    displayName: patchableDisplayName.nullable().optional(),
    username: patchableUsername,
    email: patchableEmail.optional(),
    currentDerivedKey: DerivedKeyWireSchema.optional(),
  }),
  z.strictObject({
    displayName: patchableDisplayName.nullable().optional(),
    username: patchableUsername.optional(),
    email: patchableEmail,
    currentDerivedKey: DerivedKeyWireSchema.optional(),
  }),
]);
export type PatchAuthMeRequest = z.infer<typeof PatchAuthMeRequestSchema>;

/** POST /v2/auth/password request body. */
export const PasswordChangeRequestSchema = z
  .object({
    // A still-wrapped account verifies its bcrypt hash string as the current
    // key; the new material below is always the Argon2id digest.
    currentDerivedKey: DerivedKeyWireSchema,
    algorithm: z.literal(ARGON2ID_ALGORITHM),
    salt: z.string().min(1).max(128),
    params: Argon2idParamsWireSchema,
    derivedKey: z.string().regex(DERIVED_KEY_PATTERN),
  })
  .strict();
export type PasswordChangeRequest = z.infer<typeof PasswordChangeRequestSchema>;
