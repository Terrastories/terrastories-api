/**
 * Client-stretching authentication orchestration (SPEC-V2 §6.2, §6.8, §7).
 *
 * The browser stretches the password; the server only hashes and compares.
 * Prelogin is the only step that answers before any credential is presented,
 * so it must never become an existence oracle: a real account and a fake are
 * the same `{algorithm, salt, params}` shape, and the fake is deterministic
 * per `HMAC(serverSecret, normalized identifier [+ slug])`.
 *
 * Login is the other half: resolve the account without ever taking the first
 * of several matches, verify the presented key in constant time, answer every
 * rejection with one identical failure, and feed the durable `AuthThrottle`
 * counters — per account and per IP in one database round trip.
 */
import type {
  AuthAccount,
  HonoAuthRepository,
  VerifierWrite,
} from '../repositories/hono-auth.repository.js';
import type {
  FoundationUser,
  HonoFoundationRepository,
} from '../repositories/hono-foundation.repository.js';
import {
  deterministicPreloginFake,
  parseStoredPasswordParams,
  type PreloginParams,
  type PreloginResponse,
} from '../shared/prelogin.js';
import {
  ARGON2ID_ALGORITHM,
  DERIVED_KEY_PATTERN,
  RAILS_BCRYPT_ALGORITHM,
  AuthLoginRejected,
  isWellFormedArgon2idParams,
  isCanonicalArgon2idParams,
  isCanonicalBcryptSalt,
  isCanonicalVerifierSalt,
  isStoredBcryptCost,
  isUsableVerifierSalt,
  sessionTokenDigestInput,
  type PasswordAlgorithm,
  type SessionKind,
} from '../shared/auth-policy.js';
import { constantTimeEqual, sha256Hex } from '../shared/auth-crypto.js';
import { writeAuditEntry } from '../repositories/audit-entry.repository.js';
import { normalizeSearchText } from '../shared/utils/search-normalize.js';
import { parseV2Role } from '../shared/authorization/sovereignty-policy.js';
import {
  isUniqueConstraintError,
  type UserManagementRepository,
} from '../repositories/user-management.repository.js';
import { deriveUserIdentityColumns } from '../shared/utils/derived-columns.js';

export interface PreloginInput {
  identifier: string;
  communitySlug?: string | undefined;
}

/**
 * A login request after the route has validated its wire shape.
 *
 * `upgrade` carries the client-generated Argon2id material for a wrapped
 * Rails-bcrypt login (§7 step 4); its `derivedKey` is the Argon2id key the
 * client computed with that salt and params, and it is what becomes the new
 * verifier — never the bcrypt-string `derivedKey` of the login itself.
 */
export interface LoginInput {
  identifier: string;
  communitySlug?: string | undefined;
  derivedKey: string;
  /** Present only on a wrapped Rails-bcrypt login that upgrades (§7 step 4). */
  upgrade?:
    | { algorithm: string; salt: string; params: unknown; derivedKey: string }
    | undefined;
  deviceSession?: boolean | undefined;
  /** The presented `ts_session` cookie value, for same-user rotation (#188). */
  previousToken?: string | undefined;
}

export interface LoginSuccess {
  token: string;
  user: FoundationUser;
  kind: SessionKind;
}

export class HonoAuthService {
  /**
   * `serverSecret` is the prelogin HMAC key (`AUTH_SERVER_SECRET`). It is
   * optional only so the app can be built without it; `prelogin` then fails
   * closed instead of emitting a fake keyed with a predictable value.
   *
   * `foundation` is the foundation repository that owns the authority-gated
   * session write (`createSession`); logins rotate/create session rows
   * through it rather than reimplementing the INSERT…SELECT gate.
   */
  constructor(
    readonly repository: HonoAuthRepository,
    readonly foundation: HonoFoundationRepository,
    readonly serverSecret: string | undefined,
    /** Owns the identity-guarded write of `updateOwnIdentifiers`. */
    readonly identityRepository?: UserManagementRepository
  ) {}

  /**
   * Own-profile edit (SPEC-V2 §6.2, route registry): only the display name,
   * never role, status, communityId, username or email. NFC composes without
   * case-folding so stored text matches the client. Returns the stored
   * display name (`null` clears it).
   */
  async updateOwnProfile(
    actor: FoundationUser,
    displayName: string | null,
    now: Date
  ): Promise<string | null> {
    const normalized =
      displayName === null ? null : displayName.normalize('NFC');
    await this.foundation.updateDisplayName(actor.id, normalized, now);
    return normalized;
  }

  /**
   * Own login-identifier change (`PATCH /v2/auth/me` with `username` and/or
   * `email`). Both are login identifiers, so the request must re-present the
   * current credential (`currentDerivedKey`, the same step-up as the password
   * change). A missing, wrong, throttled or no-longer-current credential is
   * one uniform `forbidden` — nothing is learned from which. Normalisation
   * and uniqueness are exactly the admin user-management rules
   * (`deriveUserIdentityColumns` + the guarded identity write); a collision is
   * `conflict`. The content-free audit row commits with the write. Sessions
   * are kept: identifiers are not session authority (the revocation trigger
   * does not list them), the credential is unchanged, and every session was
   * already issued to this same authenticated account.
   */
  async updateOwnIdentifiers(
    input: {
      user: FoundationUser;
      currentDerivedKey: string | undefined;
      displayName?: string | null | undefined;
      username?: string | undefined;
      email?: string | undefined;
    },
    clientIp: string | null,
    now: Date,
    userAgent?: string | undefined
  ): Promise<
    | {
        status: 'updated';
        displayName: string | null;
        username: string | null;
        email: string | null;
      }
    | { status: 'forbidden' }
    | { status: 'conflict' }
  > {
    const repository = this.identityRepository;
    if (repository === undefined)
      throw new Error('identity repository is not configured');
    const { user } = input;
    const audit = (outcome: 'success' | 'failure') => ({
      communityId: user.communityId,
      actorId: user.id,
      action: 'auth.identifier.change',
      resourceType: 'auth',
      resourceIds: [user.id],
      outcome,
      ipAddress: clientIp,
      userAgent: userAgent?.slice(0, 512) ?? null,
    });
    const forbidden = { status: 'forbidden' } as const;
    if (input.currentDerivedKey === undefined) return forbidden;
    const account = await this.repository.accountById(user.id);
    if (account === null) return forbidden;
    const secret = this.serverSecret;
    const throttled = secret !== undefined && secret !== '';
    if (throttled) {
      const state = await this.repository.throttleState(
        await this.repository.accountThrottleKey(account.id, secret),
        now.getTime()
      );
      if (state.blocked) return forbidden;
    }
    const stored = account.passwordVerifier;
    const verified =
      stored !== null &&
      (account.passwordAlgorithm === ARGON2ID_ALGORITHM ||
        account.passwordAlgorithm === RAILS_BCRYPT_ALGORITHM) &&
      constantTimeEqual(await sha256Hex(input.currentDerivedKey), stored);
    if (!verified) {
      if (throttled)
        await this.repository.recordLoginFailure(
          {
            account: { id: account.id, communityId: account.communityId },
            clientIp: clientIp ?? '',
            now: now.getTime(),
          },
          secret
        );
      await this.auditAuthEvent({
        ...audit('failure'),
        userAgent,
      });
      return forbidden;
    }
    if (throttled)
      await this.repository.assertThrottleWritable(
        account,
        now.getTime(),
        secret
      );
    const identity = deriveUserIdentityColumns({
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.username !== undefined ? { username: input.username } : {}),
    });
    const conflict = async () => {
      await this.auditAuthEvent({ ...audit('failure'), userAgent });
      return { status: 'conflict' } as const;
    };
    let outcome: 'updated' | 'identity_conflict' | 'stale';
    try {
      outcome = await repository.updateOwnIdentity(
        {
          id: account.id,
          communityId: account.communityId,
          anchor: {
            passwordHash: account.passwordHash,
            passwordVerifier: account.passwordVerifier,
          },
          ...(input.displayName !== undefined
            ? { displayName: input.displayName?.normalize('NFC') ?? null }
            : {}),
          ...(input.username !== undefined
            ? {
                username: input.username,
                usernameNormalized: identity.usernameNormalized ?? null,
              }
            : {}),
          ...(input.email !== undefined
            ? { email: input.email, emailNormalized: identity.emailNormalized }
            : {}),
          collision: {
            ...(identity.emailNormalized != null
              ? { emailNormalized: identity.emailNormalized }
              : {}),
            ...(identity.usernameNormalized !== undefined
              ? { usernameNormalized: identity.usernameNormalized }
              : {}),
          },
          updatedAt: now,
        },
        audit('success')
      );
    } catch (error) {
      if (isUniqueConstraintError(error)) return conflict();
      throw error;
    }
    if (outcome === 'stale') return forbidden;
    if (outcome === 'identity_conflict') return conflict();
    if (throttled)
      await this.resetThrottleBestEffort(
        account.id,
        clientIp ?? '',
        secret,
        'auth.identifier.change'
      );
    return {
      status: 'updated',
      displayName:
        input.displayName === undefined
          ? account.displayName
          : (input.displayName?.normalize('NFC') ?? null),
      username: input.username ?? account.username,
      email: input.email ?? account.email,
    };
  }

  /**
   * Verifier shape for `identifier` (+ optional `communitySlug` locator), or
   * `null` when the server secret is missing and the request must fail closed.
   *
   * An unknown slug, an unknown identifier and an ambiguous email all take the
   * fake path with the same shape and status, so neither accounts nor
   * communities can be enumerated through prelogin (SPEC-V2 §6.2, §7).
   *
   * The locator only disambiguates, and authenticates nothing (SPEC-V2
   * §6.2, §7 step 1): prelogin returns only the inputs the client's KDF
   * needs. An identifier that resolves to exactly one account answers with
   * that account's real {algorithm, salt, params} WHATEVER communitySlug is
   * sent (known, unknown, wrong, or none) — otherwise the locator itself
   * would tell a real account from a fake and a live community from a dead
   * one (Codex P1). Only an identifier matching several accounts (a shared
   * email or username) is narrowed by the slug; an unknown identifier keeps
   * the deployment-wide, slug-independent fake. Login is unchanged — an
   * unknown slug fails uniformly at login — and prelogin authenticates
   * nothing.
   */
  async prelogin(input: PreloginInput): Promise<PreloginResponse | null> {
    const secret = this.serverSecret;
    if (secret === undefined || secret === '') return null;
    const normalized = normalizeSearchText(input.identifier);
    // The population mix is read on *every* prelogin path, real or fake, and
    // served from the same short-TTL cache (finding C). Computing it only on
    // the fake path would make the real path measurably cheaper.
    const mix = await this.repository.preloginMix();
    // Resolve by identifier first. `communitySlug` is used only to
    // disambiguate an identifier that matches several accounts; it never
    // changes the answer for a uniquely resolved one (SPEC-V2 §7 step 1).
    const base = await this.repository.preloginAccount(normalized);
    let account = base.account;
    if (input.communitySlug !== undefined) {
      // The locator lookup runs on every slug-carrying request, and the
      // scoped lookup runs even for a uniquely resolved or unknown identifier
      // — against an impossible community id — so known/unknown/wrong slugs
      // all cost the same repository work and return the same answer.
      const communityId = await this.repository.communityIdBySlug(
        input.communitySlug
      );
      const scopedCommunityId =
        base.kind === 'many' && communityId !== null
          ? communityId
          : HonoAuthService.IMPOSSIBLE_COMMUNITY_ID;
      const scoped = await this.repository.preloginAccount(
        normalized,
        scopedCommunityId
      );
      account = base.kind === 'many' ? scoped.account : base.account;
    }
    if (account !== null) {
      const params = parseStoredPasswordParams(
        account.passwordAlgorithm,
        account.passwordParams
      );
      // A verifier row the client could not use, or one whose shape is not the
      // canonical one every V2 write produces, fails closed into the fake path.
      // Canonicalising the stored shape is what keeps a real row and a fake
      // indistinguishable — a legacy salt length or cost would otherwise be an
      // existence oracle (SPEC-V2 §7 "Verifier registry", findings 4–5).
      if (params !== null && HonoAuthService.isCanonicalShape(account, params))
        return {
          algorithm: account.passwordAlgorithm as PasswordAlgorithm,
          salt: account.passwordSalt as string,
          params,
        };
    }
    // The fake's mix is the deployment-wide one and the fake itself is keyed
    // only by the normalized identifier: no request-controlled value (least of
    // all the community slug) may shift it, or a real slug could be told from
    // a fake one and private/disabled communities enumerated (finding 5).
    return deterministicPreloginFake(secret, normalized, mix);
  }

  /**
   * Whether a stored verifier row carries a usable shape for the fake mirror
   * (SPEC-V2 §7 step 1): an Argon2id salt with any well-formed params shape,
   * or the 22-character bcrypt salt with a cost a Rails row actually carries.
   */
  private static isCanonicalShape(
    account: { passwordAlgorithm: string; passwordSalt: string },
    params: PreloginParams
  ): boolean {
    // Existing rows keep whatever shape they were written with (a Rails
    // cost, below-policy or policy params, any usable salt); refusing them
    // would both lock out valid accounts ahead of a policy raise and widen
    // the existence oracle. New writes are still canonical (§7 "Verifier
    // registry"); only policy-shaped rows are written today.
    if (account.passwordAlgorithm === ARGON2ID_ALGORITHM)
      return (
        isUsableVerifierSalt(account.passwordSalt) &&
        isWellFormedArgon2idParams(params)
      );
    if (account.passwordAlgorithm === RAILS_BCRYPT_ALGORITHM)
      return (
        isCanonicalBcryptSalt(account.passwordSalt) &&
        isStoredBcryptCost((params as { cost: number }).cost)
      );
    return false;
  }

  /**
   * Content-free audit entry for an auth/security event (SPEC-V2 §6.8,
   * §7 "Audit logging"). IP/UA are permitted only on auth events. A failed
   * audit write is logged content-free and never changes the auth decision —
   * the uniform 401 contract and the session-establishment path must hold
   * regardless of the audit sink.
   */
  async auditAuthEvent(input: {
    communityId: number | null;
    actorId: number | null;
    action: string;
    outcome: 'success' | 'failure';
    resourceType?: string;
    resourceIds?: Array<number | string>;
    ipAddress: string | null;
    userAgent: string | undefined;
  }): Promise<void> {
    try {
      await writeAuditEntry(this.repository.connection, {
        communityId: input.communityId,
        actorId: input.actorId,
        action: input.action,
        resourceType: input.resourceType ?? 'auth',
        resourceIds: input.resourceIds ?? [],
        outcome: input.outcome,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent?.slice(0, 512) ?? null,
      });
    } catch {
      // Content-free operational marker: the action and outcome only, never
      // identifiers, keys or content. The audit sink failing must never
      // change the authentication decision.
      // eslint-disable-next-line no-console -- the auth service has no logging seam; this is the content-free fallback
      console.error('auth audit write failed', {
        action: input.action,
        outcome: input.outcome,
      });
    }
  }

  /**
   * Clear the per-account and per-IP failure counters after a successful
   * verification (SPEC-V2 §6.10: counters reset on success). The session,
   * verifier or identity write has already committed when this runs, so a
   * failed reset is housekeeping: logged content-free, never a 503 that
   * denies a change that is already durable — the non-fatal reset recovery,
   * claim and the sovereignty step-ups already apply. A counter left behind
   * can only block sooner, never later.
   */
  private async resetThrottleBestEffort(
    accountId: number,
    clientIp: string,
    secret: string,
    action: 'auth.login' | 'auth.password.change' | 'auth.identifier.change'
  ): Promise<void> {
    try {
      await this.repository.resetAccountThrottle(accountId, clientIp, secret);
    } catch {
      // eslint-disable-next-line no-console -- the auth service has no logging seam; this is the content-free fallback
      console.error('auth throttle reset failed', {
        action: `${action}.throttle_reset`,
        outcome: 'failure',
      });
    }
  }

  /**
   * Authenticate one login attempt (§7 steps 3–4, step 6).
   *
   * Every rejection raises {@link AuthLoginRejected} — the same failure for an
   * unknown slug, an unknown identifier, an ambiguous email, a wrong key and a
   * throttled attempt — and the route renders that as one `401` body. A
   * rejected attempt also feeds the per-IP counter and, when the identifier
   * resolved to exactly one account, that account's counter.
   *
   * A successful attempt resets both the per-account and the per-IP counters
   * (SPEC-V2 §6.10) — a shared NAT must not keep a lockout from a stranger's
   * typos — writes the verifier when the account upgrades, and establishes the
   * session.
   */
  async login(
    input: LoginInput,
    clientIp: string,
    now: Date,
    userAgent?: string | undefined
  ): Promise<LoginSuccess> {
    const secret = this.serverSecret;
    // Login fails closed without a key exactly as prelogin does, and with the
    // same uniform failure: a deployment that cannot key its throttle must not
    // answer differently from any other rejected credential.
    if (secret === undefined || secret === '') throw new AuthLoginRejected();
    // The per-IP brake is read *before* any resolution: an unresolved guess
    // costs the server almost nothing, so the attacker's own per-IP backoff is
    // the only bound on identifier guessing (SPEC-V2 §6.8, §7 step 6). Reading
    // it here — not only on the resolved path — is what makes that bound real
    // (finding 2).
    const ipBlocked = await this.repository.throttleState(
      await this.repository.ipThrottleKey(clientIp, secret),
      now.getTime()
    );
    if (ipBlocked.blocked)
      // A blocked address writes nothing (finding B): no throttle row and no
      // audit row, so a block cannot be used to amplify writes.
      throw new AuthLoginRejected();
    const normalized = normalizeSearchText(input.identifier);
    const communityId =
      input.communitySlug === undefined
        ? undefined
        : await this.repository.communityIdBySlug(input.communitySlug);
    // An unknown slug must cost the same as a known slug with an unknown
    // identifier: the same lookup against an impossible community id and the
    // same dummy work, so the slug is not distinguishable by cost (item 8).
    if (input.communitySlug !== undefined && communityId === null) {
      await this.repository.loginCandidates(
        input.identifier,
        normalized,
        HonoAuthService.IMPOSSIBLE_COMMUNITY_ID
      );
      await this.burnUnresolvedWork(input.derivedKey, secret, now);
      return this.reject(null, clientIp, userAgent, now, secret);
    }
    const candidates = await this.repository.loginCandidates(
      input.identifier,
      normalized,
      communityId ?? undefined
    );
    // Never the first match: exactly one row may resolve, and only when it
    // passes the authority gate (§6.2, HonoFoundationRepository).
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    if (candidate === undefined) {
      // Unknown identifier and ambiguous email must cost the same as a
      // resolved one: a dummy account throttle read plus the same SHA-256 and
      // constant-time compare (finding D).
      await this.burnUnresolvedWork(input.derivedKey, secret, now);
      return this.reject(null, clientIp, userAgent, now, secret);
    }
    if (!HonoAuthService.allowed(candidate))
      return this.reject(candidate, clientIp, userAgent, now, secret);
    const account = candidate as AuthAccount;
    // The per-account counter is read only once exactly one account resolved:
    // an unresolved attempt must not write (or read) an account row.
    const accountBlocked = await this.repository.throttleState(
      await this.repository.accountThrottleKey(account.id, secret),
      now.getTime()
    );
    if (accountBlocked.blocked) {
      // A blocked account must not be distinguishable from an unresolved
      // identifier by the time the server spends on it: burn the same dummy
      // account read and the same SHA-256/constant-time compare. A blocked
      // attempt writes nothing, so it cannot amplify into audit or throttle
      // rows (item 7).
      await this.burnUnresolvedWork(input.derivedKey, secret, now);
      throw new AuthLoginRejected();
    }
    const verification = await this.verifierFor(account, input);
    if (!verification.ok)
      return this.reject(account, clientIp, userAgent, now, secret);
    await this.repository.assertThrottleWritable(
      account,
      now.getTime(),
      secret
    );
    const kind: SessionKind =
      input.deviceSession === true ? 'device' : 'standard';
    const user = HonoAuthService.userOf(account);
    const established = await this.repository.establishLogin({
      repository: this.foundation,
      account,
      user,
      verifier: verification.write,
      kind,
      now,
      previousToken: sessionTokenDigestInput(input.previousToken) ?? undefined,
    });
    // The authority gate lost the race (a concurrent reset/disable changed the
    // row between the read and the write): a uniform failure and no session.
    if (!established)
      return this.reject(account, clientIp, userAgent, now, secret);
    await this.resetThrottleBestEffort(
      account.id,
      clientIp,
      secret,
      'auth.login'
    );
    await this.auditAuthEvent({
      communityId: account.communityId,
      actorId: account.id,
      action: 'auth.login',
      outcome: 'success',
      resourceIds: [account.id],
      ipAddress: clientIp,
      userAgent,
    });
    if (established.verifierWritten)
      // A wrapped Rails-bcrypt verifier was replaced by the Argon2id
      // material in the same atomic write (§7 step 4).
      await this.auditAuthEvent({
        communityId: account.communityId,
        actorId: account.id,
        action: 'auth.upgrade',
        outcome: 'success',
        resourceIds: [account.id],
        ipAddress: clientIp,
        userAgent,
      });
    return { token: established.token, user, kind };
  }

  /**
   * The verifier columns this login must store, and whether it may proceed.
   *
   * `ok: false` rejects the attempt — a wrong key, a missing or below-policy
   * upgrade, an unsupported or malformed stored verifier row (§7 steps 3–4,
   * "Verifier registry"). `write: null` is a plain Argon2id login that stores
   * nothing: the session write is authority-gated on its own, and a no-op
   * re-write would only spend a D1 row write. A wrapped bcrypt login stores
   * the upgraded material in the same atomic flow that establishes the
   * session (§7 step 4); a rejected upgrade leaves the bcrypt row unchanged
   * and fails the login with the uniform failure.
   *
   * Wrapped accounts require the `upgrade` in the same request — the client
   * always sends it (§7 step 4), so every migrated login converges onto the
   * Argon2id verifier instead of stranding the account on the wrapper.
   */
  private async verifierFor(
    account: AuthAccount,
    input: LoginInput
  ): Promise<{ ok: true; write: VerifierWrite | null } | { ok: false }> {
    const digest = await sha256Hex(input.derivedKey);
    const stored = account.passwordVerifier;
    if (stored === null) return { ok: false };
    const algorithm = account.passwordAlgorithm;
    if (algorithm === ARGON2ID_ALGORITHM) {
      if (!constantTimeEqual(digest, stored)) return { ok: false };
      return { ok: true, write: null };
    }
    if (algorithm === RAILS_BCRYPT_ALGORITHM) {
      // The stored verifier is SHA-256 of the Rails bcrypt hash string, and the
      // client sends that same string as `derivedKey` (§7 step 4).
      // $2a$/$2b$/$2y$ are byte-identical past the prefix. Migrated verifiers wrap
      // the canonical $2b$ form, but a client may send $2a$/$2y$ and a stored
      // verifier may have been wrapped from the raw prefix; accept either form
      // of the same secret. Both comparisons always run.
      const bcryptDigest = await sha256Hex(
        input.derivedKey.replace(/^\$2[ay]\$/, () => '$2b$')
      );
      const matches =
        Number(constantTimeEqual(bcryptDigest, stored)) |
        Number(constantTimeEqual(digest, stored));
      if (matches === 0) return { ok: false };
      // A migrated account must upgrade in this same request; the upgrade must
      // be present, Argon2id, at or above the policy, and carry a usable salt.
      const upgrade = input.upgrade;
      if (upgrade === undefined) return { ok: false };
      if (upgrade.algorithm !== ARGON2ID_ALGORITHM) return { ok: false };
      // The upgraded material must be the one canonical shape every V2 write
      // produces (16-byte salt, named policy params); anything weaker — or any
      // other shape — is refused without revealing the policy (findings 4–5).
      if (!isCanonicalArgon2idParams(upgrade.params)) return { ok: false };
      if (!isCanonicalVerifierSalt(upgrade.salt)) return { ok: false };
      if (!DERIVED_KEY_PATTERN.test(upgrade.derivedKey)) return { ok: false };
      const { memoryKiB, iterations, parallelism } = upgrade.params;
      return {
        ok: true,
        write: {
          passwordHash: account.passwordHash,
          // The upgraded verifier is SHA-256 of the Argon2id-derived key the
          // client computed with the returned salt and params (§7 step 4) —
          // never the bcrypt-string `derivedKey` of the login itself.
          passwordVerifier: await sha256Hex(upgrade.derivedKey),
          passwordAlgorithm: ARGON2ID_ALGORITHM,
          passwordSalt: upgrade.salt,
          passwordParams: JSON.stringify({
            memoryKiB,
            iterations,
            parallelism,
          }),
        },
      };
    }
    // Unsupported, malformed or tampered verifier row: fail closed without
    // revealing which check failed (§7 "Verifier registry").
    return { ok: false };
  }

  /**
   * The authority gate a login candidate must still pass (§6.2, §7): an active
   * canonical-V2 account whose community is active, or an own-community
   * administrator or designated steward of a disabled community, or a
   * null-community `super_admin`.
   */
  private static allowed(account: AuthAccount): boolean {
    if (!account.isActive) return false;
    if (!parseV2Role(account.role)) return false;
    if (account.communityId === null) return account.role === 'super_admin';
    if (account.communityIsActive === true) return true;
    return (
      account.communityIsActive === false &&
      (account.role === 'admin' || account.isDesignatedSteward)
    );
  }

  private static userOf(account: AuthAccount): FoundationUser {
    const role = parseV2Role(account.role);
    if (role === null) throw new AuthLoginRejected();
    return {
      id: account.id,
      email: account.email,
      username: account.username,
      displayName: account.displayName,
      passwordHash: account.passwordHash,
      role,
      communityId: account.communityId,
    };
  }

  /**
   * A fixed non-account throttle key and verifier so an unresolved login runs
   * the same work as a resolved one: one account throttle read plus the same
   * SHA-256 and constant-time compare (finding D). The verifier is a constant
   * 64-hex digest, never credential-shaped.
   */
  private static readonly DUMMY_ACCOUNT_ID = 0;
  private static readonly DUMMY_VERIFIER = '0'.repeat(64);
  /** No community may carry id -1; used so an unknown-slug lookup matches nothing. */
  private static readonly IMPOSSIBLE_COMMUNITY_ID = -1;

  private async burnUnresolvedWork(
    derivedKey: string,
    secret: string,
    now: Date
  ): Promise<void> {
    await this.repository.throttleState(
      await this.repository.accountThrottleKey(
        HonoAuthService.DUMMY_ACCOUNT_ID,
        secret
      ),
      now.getTime()
    );
    const digest = await sha256Hex(derivedKey);
    constantTimeEqual(digest, HonoAuthService.DUMMY_VERIFIER);
  }

  /**
   * Record one rejected attempt and raise the uniform failure. */
  private async reject(
    account: AuthAccount | null,
    clientIp: string,
    userAgent: string | undefined,
    now: Date,
    secret: string
  ): Promise<never> {
    await this.repository.recordLoginFailure(
      {
        account:
          account === null
            ? null
            : { id: account.id, communityId: account.communityId },
        clientIp,
        now: now.getTime(),
      },
      secret
    );
    await this.auditAuthEvent({
      communityId: account?.communityId ?? null,
      actorId: account?.id ?? null,
      action: 'auth.login',
      outcome: 'failure',
      resourceIds: account === null ? [] : [account.id],
      ipAddress: clientIp,
      userAgent,
    });
    throw new AuthLoginRejected();
  }

  /**
   * Change the account's password (`POST /v2/auth/password`, §7 step 4 and
   * "Verifier registry"). Verifies the presented key against the stored
   * verifier, then writes the new material atomically in the same guarded
   * flow that establishes a fresh session: the verifier change fires the
   * revocation trigger, so the account's other sessions die first and the
   * fresh one survives — one row per device afterwards.
   *
   * Throws {@link AuthLoginRejected} for any rejected attempt (wrong key, a
   * malformed stored verifier row, a code-only account). Returns `null`
   * when the write loses the authority race — a concurrent reset changed the
   * row between the read and the write — so the route can answer 409.
   */
  async changePassword(
    input: {
      user: FoundationUser;
      currentDerivedKey: string;
      derivedKey: string;
      salt: string;
      params: unknown;
    },
    kind: SessionKind,
    presentedToken: string | undefined,
    clientIp: string,
    now: Date,
    userAgent?: string | undefined
  ): Promise<{ token: string } | null> {
    const user = input.user;
    const account = await this.repository.accountById(user.id);
    if (account === null) {
      await this.auditAuthEvent({
        communityId: null,
        actorId: null,
        action: 'auth.password.change',
        outcome: 'failure',
        ipAddress: clientIp,
        userAgent,
      });
      return null;
    }
    const secret = this.serverSecret;
    // A blocked account cannot change its password, and the attempt writes
    // nothing (finding G/B): the uniform 401 is all the caller learns.
    if (secret !== undefined && secret !== '') {
      const blocked = await this.repository.throttleState(
        await this.repository.accountThrottleKey(account.id, secret),
        now.getTime()
      );
      if (blocked.blocked) throw new AuthLoginRejected();
    }
    // Any rejected attempt feeds the per-account counter, is audited, and is
    // the same uniform failure (SPEC-V2 §7 "failed verification"; finding G).
    const rejectChange = async (): Promise<never> => {
      if (secret !== undefined && secret !== '')
        await this.repository.recordLoginFailure(
          {
            account: { id: account.id, communityId: account.communityId },
            clientIp,
            now: now.getTime(),
          },
          secret
        );
      await this.auditAuthEvent({
        communityId: account.communityId,
        actorId: account.id,
        action: 'auth.password.change',
        outcome: 'failure',
        resourceIds: [account.id],
        ipAddress: clientIp,
        userAgent,
      });
      throw new AuthLoginRejected();
    };
    const digest = await sha256Hex(input.currentDerivedKey);
    const stored = account.passwordVerifier;
    if (stored === null) return rejectChange();
    if (
      account.passwordAlgorithm !== ARGON2ID_ALGORITHM &&
      account.passwordAlgorithm !== RAILS_BCRYPT_ALGORITHM
    )
      return rejectChange();
    if (!constantTimeEqual(digest, stored)) return rejectChange();
    // New material must be the one canonical Argon2id shape every V2 write
    // produces (16-byte salt, named policy params); anything weaker — or any
    // other shape — is refused without revealing the policy.
    if (!isCanonicalArgon2idParams(input.params)) return rejectChange();
    if (!isCanonicalVerifierSalt(input.salt)) return rejectChange();
    if (secret !== undefined && secret !== '')
      await this.repository.assertThrottleWritable(
        account,
        now.getTime(),
        secret
      );
    const { memoryKiB, iterations, parallelism } = input.params;
    const write: VerifierWrite = {
      passwordHash: account.passwordHash,
      passwordVerifier: await sha256Hex(input.derivedKey),
      passwordAlgorithm: ARGON2ID_ALGORITHM,
      passwordSalt: input.salt,
      passwordParams: JSON.stringify({ memoryKiB, iterations, parallelism }),
    };
    const established = await this.repository.establishLogin({
      repository: this.foundation,
      account,
      // The session write and the verifier write must share one authority
      // anchor, so a coupled write cannot create a session while the verifier
      // update misses on a stale `password_hash` (finding 7).
      user: { ...user, passwordHash: account.passwordHash },
      verifier: write,
      kind,
      now,
      previousToken: sessionTokenDigestInput(presentedToken) ?? undefined,
    });
    // The authority gate lost the race (a concurrent reset changed the row):
    // the coupled write is all-or-nothing, so the new verifier is not stored
    // and no session is issued. Audited as a rejected attempt; it reveals
    // nothing beyond the rejection itself.
    if (!established) {
      await this.auditAuthEvent({
        communityId: account.communityId,
        actorId: account.id,
        action: 'auth.password.change',
        outcome: 'failure',
        resourceIds: [account.id],
        ipAddress: clientIp,
        userAgent,
      });
      return null;
    }
    if (!established.verifierWritten) {
      // Defensive: the session landed but the verifier update did not. The
      // password did not change, so report the failure truthfully rather than
      // a success the caller did not achieve.
      await this.auditAuthEvent({
        communityId: account.communityId,
        actorId: account.id,
        action: 'auth.password.change',
        outcome: 'failure',
        resourceIds: [account.id],
        ipAddress: clientIp,
        userAgent,
      });
      return null;
    }
    if (secret !== undefined && secret !== '')
      await this.resetThrottleBestEffort(
        account.id,
        clientIp,
        secret,
        'auth.password.change'
      );
    await this.auditAuthEvent({
      communityId: account.communityId,
      actorId: account.id,
      action: 'auth.password.change',
      outcome: 'success',
      resourceIds: [account.id],
      ipAddress: clientIp,
      userAgent,
    });
    return { token: established.token };
  }
}
