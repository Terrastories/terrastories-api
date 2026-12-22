import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS_JSON,
  RAILS_BCRYPT_ALGORITHM,
} from '../../src/shared/auth-policy.js';
import { createHash } from 'node:crypto';
import { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';
import {
  StorageChecksumMismatchError,
  type FoundationStorage,
} from '../../src/services/hono-foundation.service.js';
import type { ErasureRecordStore } from '../../src/services/erasure-record-store.js';
import { DirectUploadSessionResponseSchema } from '../../src/shared/schemas/media-uploads-v2.js';
import {
  ALLOWED_UPLOAD_FIELDS,
  MEDIA_MIME_RULES,
  MediaUploadResponseSchema,
} from '../../src/shared/schemas/media-v2.js';
import {
  ALLOWED_CSV_MIME_TYPES,
  ImportManifestDetailResponseSchema,
} from '../../src/shared/schemas/imports.js';
import { VerifierMaterialSchema } from '../../src/shared/schemas/users-admin.js';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { communitiesSqlite } from '../../src/db/schema/communities.js';
import { usersSqlite } from '../../src/db/schema/users.js';
import { normalizeSearchText } from '../../src/shared/utils/search-normalize.js';
import { SCHEMA_MAP } from '../../scripts/openapi/schema-map.js';
import { OPENAPI_PATH, OPTIONAL_BODY } from '../../scripts/openapi/generate.js';
import { mountedRouteKeys } from '../../scripts/openapi/route-table.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
  makeVerifierSalt,
} from '../hono/auth-test-utils.js';

/**
 * #148: the generated OpenAPI document must describe what the real Hono app
 * answers. Representative calls assert the observed status is listed for the
 * operation and, where a response schema is mapped, that the body validates
 * against it; an anonymous sweep proves the `security` flag of every
 * operation against the live session gate.
 */
const ORIGIN = 'https://api.example.test';
const sha256Of = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

interface Operation {
  security: unknown[];
  responses: Record<string, { content?: Record<string, { schema?: unknown }> }>;
}
const doc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf8')) as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, unknown> };
};

/** Inline `#/components/schemas/*` references of an emitted JSON Schema. */
function inlineRefs(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(inlineRefs);
  if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    const ref = record['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/components/schemas/'))
      return inlineRefs(doc.components.schemas[ref.split('/').pop()!]);
    return Object.fromEntries(
      Object.entries(record).map(([k, v]) => [k, inlineRefs(v)])
    );
  }
  return node;
}
const operationFor = (method: string, template: string): Operation => {
  const op =
    doc.paths[template.replace(/:([A-Za-z0-9_]+)/g, '{$1}')]?.[
      method.toLowerCase()
    ];
  if (!op)
    throw new Error(`${method} ${template} missing from ${OPENAPI_PATH}`);
  return op;
};

describe('V2 OpenAPI runtime contract', () => {
  const openDbs: Sqlite.Database[] = [];
  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
  });

  async function setup(opts: { erasureStore?: ErasureRecordStore } = {}) {
    const sqlite = new Sqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    openDbs.push(sqlite);
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: 'src/db/migrations' });
    const [community] = await db
      .insert(communitiesSqlite)
      .values({
        name: 'Contract Alpha',
        slug: 'contract-alpha',
        locale: 'en',
        publicStories: true,
        isActive: true,
      })
      .returning();
    const derivedKey = makeDerivedKey();
    await db.insert(usersSqlite).values({
      email: 'admin@contract.test',
      username: 'contract_admin',
      emailNormalized: normalizeSearchText('admin@contract.test'),
      usernameNormalized: normalizeSearchText('contract_admin'),
      firstName: 'Contract',
      lastName: 'Admin',
      ...(await argon2Seed(derivedKey)),
      role: 'admin',
      communityId: community!.id,
      isActive: true,
    });
    const objects = new Map<string, Uint8Array>();
    const storage: FoundationStorage = {
      fenceCommunity: async () => {},
      read: async (key, range) => {
        const bytes = objects.get(key);
        if (!bytes) return null;
        return {
          size: bytes.byteLength,
          body: range ? bytes.subarray(range.start, range.end + 1) : bytes,
        };
      },
      delete: async (key) => {
        objects.delete(key);
      },
      put: async (key, body, options) => {
        const bytes =
          body instanceof Uint8Array
            ? body
            : new Uint8Array(await new Response(body).arrayBuffer());
        if (options?.sha256 && sha256Of(bytes) !== options.sha256)
          throw new StorageChecksumMismatchError();
        objects.set(key, bytes);
        return { size: bytes.byteLength };
      },
      list: async () => ({ entries: [], truncated: false }),
    };
    const app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      storage,
      mediaCleanup: new MediaCleanupCoordinator(db, storage),
      erasureStore: opts.erasureStore ?? {
        list: async () => [],
        write: async () => {},
      },
      serverSecret: makeServerSecret(),
      secureCookies: false,
      publicOrigin: ORIGIN,
      trustProxy: true,
    });
    const call = (
      method: string,
      path: string,
      opts: { cookie?: string; body?: unknown } = {}
    ) =>
      app.request(`${ORIGIN}${path}`, {
        method,
        headers: {
          'x-forwarded-for': '198.51.100.20',
          ...(opts.cookie ? { Cookie: opts.cookie } : {}),
          ...(opts.body !== undefined
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    const login = async () => {
      const res = await call('POST', '/v2/auth/login', {
        body: { identifier: 'contract_admin', derivedKey },
      });
      expect(res.status).toBe(200);
      const token = /ts_session=([^;]+)/.exec(
        res.headers.get('set-cookie') ?? ''
      );
      return `ts_session=${token![1]}`;
    };
    const addMember = async () => {
      const memberKey = makeDerivedKey();
      const [member] = await db
        .insert(usersSqlite)
        .values({
          email: 'member@contract.test',
          username: 'contract_member',
          emailNormalized: normalizeSearchText('member@contract.test'),
          usernameNormalized: normalizeSearchText('contract_member'),
          firstName: 'Contract',
          lastName: 'Member',
          ...(await argon2Seed(memberKey)),
          role: 'member',
          communityId: community!.id,
          isActive: true,
        })
        .returning();
      const res = await call('POST', '/v2/auth/login', {
        body: { identifier: 'contract_member', derivedKey: memberKey },
      });
      const token = /ts_session=([^;]+)/.exec(
        res.headers.get('set-cookie') ?? ''
      );
      return {
        id: member!.id,
        derivedKey: memberKey,
        cookie: `ts_session=${token![1]}`,
      };
    };
    return { app, call, db, community, derivedKey, login, addMember };
  }

  /** Assert the status is documented and a mapped schema accepts the body. */
  async function check(
    res: Response,
    method: string,
    template: string,
    expected: number
  ) {
    expect(res.status).toBe(expected);
    const op = operationFor(method, template);
    expect(Object.keys(op.responses), `${method} ${template}`).toContain(
      String(res.status)
    );
    // The emitted document, not only the source zod schema, must accept the
    // live body (success and error alike) and name the real content type.
    const emitted =
      op.responses[String(res.status)]?.content?.['application/json']?.schema;
    if (res.status === 204) {
      // Bodyless success: no content documented, none sent.
      expect(
        emitted,
        `${method} ${template} 204 has no content`
      ).toBeUndefined();
      expect(await res.text()).toBe('');
      return;
    }
    expect(
      emitted,
      `${method} ${template} ${res.status} must document a JSON schema`
    ).toBeDefined();
    {
      expect(
        res.headers.get('content-type') ?? '',
        `${method} ${template}`
      ).toContain('application/json');
      const body: unknown = await res.clone().json();
      const parsed = z
        .fromJSONSchema(inlineRefs(emitted) as never)
        .safeParse(body);
      expect(
        parsed.success ? 'valid' : JSON.stringify(parsed.error.issues),
        `${method} ${template} ${res.status} emitted schema`
      ).toBe('valid');
    }
    const schema = SCHEMA_MAP[`${method} ${template}`]?.response;
    if (schema && res.status >= 200 && res.status < 300) {
      const parsed = schema.safeParse(await res.json());
      expect(
        parsed.success ? 'valid' : JSON.stringify(parsed.error.issues),
        `${method} ${template} body`
      ).toBe('valid');
    }
  }

  it('login answers 200, 400 and 401 as documented', async () => {
    const { call, derivedKey } = await setup();
    const t = '/v2/auth/login';
    const good = { identifier: 'contract_admin', derivedKey };
    await check(await call('POST', t, { body: good }), 'POST', t, 200);
    await check(await call('POST', t, { body: {} }), 'POST', t, 400);
    const bad = { ...good, derivedKey: makeDerivedKey() };
    await check(await call('POST', t, { body: bad }), 'POST', t, 401);
  });

  it('every listed auth operation documents request and success schemas', () => {
    const verifier = {
      algorithm: ARGON2ID_ALGORITHM,
      salt: makeVerifierSalt(),
      params: JSON.parse(ARGON2ID_PARAMS_JSON) as Record<string, unknown>,
      derivedKey: makeDerivedKey(),
    };
    // Mutations with a body: a valid sample must satisfy both the mapped
    // zod schema and the emitted JSON schema, and the body is required.
    const withBody: Array<[string, string, unknown]> = [
      ['POST', '/v2/auth/prelogin', { identifier: 'contract_admin' }],
      [
        'POST',
        '/v2/auth/login',
        { identifier: 'contract_admin', derivedKey: makeDerivedKey() },
      ],
      ['PATCH', '/v2/auth/me', { displayName: 'Contract Renamed' }],
      [
        'POST',
        '/v2/auth/password',
        { currentDerivedKey: makeDerivedKey(), ...verifier },
      ],
      [
        'POST',
        '/v2/auth/recovery/redeem',
        { code: 'contract-recovery-code', password: verifier },
      ],
    ];
    for (const [method, template, sample] of withBody) {
      const label = `${method} ${template}`;
      const op = operationFor(method, template) as unknown as {
        requestBody?: {
          required: boolean;
          content: Record<string, { schema?: unknown }>;
        };
      };
      const emitted = op.requestBody?.content['application/json']?.schema;
      expect(emitted, `${label} request schema`).toBeDefined();
      expect(op.requestBody?.required, label).toBe(true);
      const parsed = z
        .fromJSONSchema(inlineRefs(emitted) as never)
        .safeParse(sample);
      expect(
        parsed.success ? 'valid' : JSON.stringify(parsed.error.issues),
        `${label} emitted request schema`
      ).toBe('valid');
      const mapped = SCHEMA_MAP[label]?.request;
      expect(mapped, `${label} mapped request schema`).toBeDefined();
      expect(mapped!.safeParse(sample).success, label).toBe(true);
    }
    // JSON successes: a 200 schema is documented and mapped.
    for (const [method, template] of [
      ['POST', '/v2/auth/prelogin'],
      ['POST', '/v2/auth/login'],
      ['GET', '/v2/auth/me'],
      ['PATCH', '/v2/auth/me'],
      ['POST', '/v2/auth/password'],
      ['POST', '/v2/auth/recovery/redeem'],
    ] as const) {
      const label = `${method} ${template}`;
      expect(
        operationFor(method, template).responses['200']?.content?.[
          'application/json'
        ]?.schema,
        `${label} 200 schema`
      ).toBeDefined();
      expect(
        SCHEMA_MAP[label]?.response,
        `${label} mapped response schema`
      ).toBeDefined();
    }
    // Bodyless successes: 204 is documented with no content and no body.
    for (const template of ['/v2/auth/logout', '/v2/auth/revoke']) {
      const op = operationFor('POST', template) as unknown as {
        requestBody?: unknown;
      };
      expect(op.requestBody, template).toBeUndefined();
      const res204 = operationFor('POST', template).responses['204'];
      expect(res204, template).toBeDefined();
      expect(res204?.content, template).toBeUndefined();
    }
  });

  it('emitted and mapped auth request schemas reject malformed bodies', async () => {
    const verifier = {
      algorithm: ARGON2ID_ALGORITHM,
      salt: makeVerifierSalt(),
      params: JSON.parse(ARGON2ID_PARAMS_JSON) as Record<string, unknown>,
      derivedKey: makeDerivedKey(),
    };
    const validKey = makeDerivedKey();
    // A wrapped Rails-bcrypt hash string is a valid derived-key wire shape.
    const bcryptKey = `$2b$12$${'A'.repeat(53)}`;
    const invalid: Array<[string, string, unknown, string]> = [
      ['POST', '/v2/auth/prelogin', {}, 'missing identifier'],
      [
        'POST',
        '/v2/auth/login',
        { identifier: 'contract_admin', derivedKey: 'zz' },
        'malformed derivedKey',
      ],
      ['PATCH', '/v2/auth/me', {}, 'empty patch'],
      [
        'PATCH',
        '/v2/auth/me',
        { currentDerivedKey: validKey },
        'step-up-only patch',
      ],
      [
        'PATCH',
        '/v2/auth/me',
        { displayName: 'Contract Renamed', currentDerivedKey: 'zz' },
        'malformed step-up key',
      ],
      [
        'POST',
        '/v2/auth/password',
        { currentDerivedKey: 'zz', ...verifier },
        'malformed currentDerivedKey',
      ],
    ];
    for (const [method, template, sample, label] of invalid) {
      const op = operationFor(method, template) as unknown as {
        requestBody?: {
          content: Record<string, { schema?: unknown }>;
        };
      };
      const emitted = op.requestBody?.content['application/json']?.schema;
      expect(
        z.fromJSONSchema(inlineRefs(emitted) as never).safeParse(sample)
          .success,
        `${method} ${template} emitted: ${label}`
      ).toBe(false);
      const mapped = SCHEMA_MAP[`${method} ${template}`]?.request;
      expect(mapped, `${method} ${template}`).toBeDefined();
      expect(mapped!.safeParse(sample).success, label).toBe(false);
    }
    // `params` is the one deliberate documented/runtime split (see
    // Argon2idParamsWireSchema): the emitted document carries the strict
    // canonical three-field shape, while the runtime schema accepts any
    // object and lets `isCanonicalArgon2idParams` decide, exactly as on
    // `main` before #148. These samples are therefore rejected by the
    // emitted schema and accepted by the mapped (runtime) one; their live
    // original results are asserted in the next test.
    const documentedOnly: Array<[string, string, unknown, string]> = [
      [
        'POST',
        '/v2/auth/login',
        {
          identifier: 'contract_admin',
          derivedKey: validKey,
          upgrade: { ...verifier, params: {} },
        },
        'empty upgrade params',
      ],
      [
        'POST',
        '/v2/auth/login',
        {
          identifier: 'contract_admin',
          derivedKey: validKey,
          upgrade: { ...verifier, params: { ...verifier.params, extra: 1 } },
        },
        'extra upgrade params key',
      ],
      [
        'POST',
        '/v2/auth/password',
        { currentDerivedKey: validKey, ...verifier, params: {} },
        'empty params',
      ],
      [
        'POST',
        '/v2/auth/password',
        {
          currentDerivedKey: validKey,
          ...verifier,
          params: { ...verifier.params, extra: 1 },
        },
        'extra params key',
      ],
      [
        'POST',
        '/v2/auth/recovery/redeem',
        {
          code: 'contract-recovery-code',
          password: { ...verifier, params: {} },
        },
        'redeem empty params',
      ],
      [
        'POST',
        '/v2/auth/recovery/redeem',
        {
          code: 'contract-recovery-code',
          password: { ...verifier, params: { ...verifier.params, extra: 1 } },
        },
        'redeem extra params key',
      ],
      [
        'POST',
        '/v2/bootstrap',
        {
          community: { name: 'Contract Bootstrap' },
          admin: {
            username: 'contract_boot',
            email: 'boot@contract.test',
            password: { ...verifier, params: {} },
          },
        },
        'bootstrap empty params',
      ],
      [
        'POST',
        '/v2/bootstrap/claim',
        {
          token: 'contract-claim-token',
          username: 'contract_claim',
          email: 'claim@contract.test',
          password: { ...verifier, params: { ...verifier.params, extra: 1 } },
        },
        'claim extra params key',
      ],
    ];
    for (const [method, template, sample, label] of documentedOnly) {
      const op = operationFor(method, template) as unknown as {
        requestBody?: {
          content: Record<string, { schema?: unknown }>;
        };
      };
      const emitted = op.requestBody?.content['application/json']?.schema;
      expect(
        z.fromJSONSchema(inlineRefs(emitted) as never).safeParse(sample)
          .success,
        `${method} ${template} emitted: ${label}`
      ).toBe(false);
      const mapped = SCHEMA_MAP[`${method} ${template}`]?.request;
      expect(mapped, `${method} ${template}`).toBeDefined();
      expect(mapped!.safeParse(sample).success, label).toBe(true);
    }
    // The same runtime schema backs POST /v2/users and the admin password
    // reset, which have no schema-map entry of their own.
    expect(
      VerifierMaterialSchema.safeParse({ ...verifier, params: {} }).success,
      'verifier material empty params runtime'
    ).toBe(true);
    expect(
      VerifierMaterialSchema.safeParse({
        ...verifier,
        params: { ...verifier.params, extra: 1 },
      }).success,
      'verifier material extra params key runtime'
    ).toBe(true);
    // The bcrypt wire shape passes both the login schemas.
    const loginSample = { identifier: 'contract_admin', derivedKey: bcryptKey };
    const loginEmitted = (
      operationFor('POST', '/v2/auth/login') as unknown as {
        requestBody?: { content: Record<string, { schema?: unknown }> };
      }
    ).requestBody?.content['application/json']?.schema;
    expect(
      z.fromJSONSchema(inlineRefs(loginEmitted) as never).safeParse(loginSample)
        .success,
      'bcrypt derivedKey emitted'
    ).toBe(true);
    expect(
      SCHEMA_MAP['POST /v2/auth/login']!.request!.safeParse(loginSample)
        .success,
      'bcrypt derivedKey mapped'
    ).toBe(true);
    // The live route rejects the same malformed body with a documented 400.
    // (`params` bodies are covered live by the next test: they keep their
    // original, non-400-on-the-wire results.)
    const { call, login } = await setup();
    const cookie = await login();
    await check(
      await call('PATCH', '/v2/auth/me', { cookie, body: {} }),
      'PATCH',
      '/v2/auth/me',
      400
    );
  });

  it('params keep their original runtime acceptance: extra keys succeed, empty hits the canonical check', async () => {
    const canonical = JSON.parse(ARGON2ID_PARAMS_JSON) as Record<
      string,
      unknown
    >;
    const material = (params: Record<string, unknown>) => ({
      algorithm: ARGON2ID_ALGORITHM,
      salt: makeVerifierSalt(),
      params,
      derivedKey: makeDerivedKey(),
    });
    const errorOf = async (res: Response): Promise<string> =>
      ((await res.clone().json()) as { error: string }).error;
    // Password change: `params: {}` is the requirements 400 (not the wire
    // schema's "Invalid request"), and canonical-plus-extra succeeds.
    {
      const { call, login, derivedKey } = await setup();
      const cookie = await login();
      const empty = await call('POST', '/v2/auth/password', {
        cookie,
        body: { currentDerivedKey: derivedKey, ...material({}) },
      });
      expect(await errorOf(empty)).toBe('Password does not meet requirements');
      await check(empty, 'POST', '/v2/auth/password', 400);
      await check(
        await call('POST', '/v2/auth/password', {
          cookie,
          body: {
            currentDerivedKey: derivedKey,
            ...material({ ...canonical, extra: 1 }),
          },
        }),
        'POST',
        '/v2/auth/password',
        200
      );
    }
    // An Argon2id login ignores `upgrade` entirely, so an empty upgrade
    // params still logs in with the correct key.
    {
      const { call, derivedKey } = await setup();
      await check(
        await call('POST', '/v2/auth/login', {
          body: {
            identifier: 'contract_admin',
            derivedKey,
            upgrade: material({}),
          },
        }),
        'POST',
        '/v2/auth/login',
        200
      );
    }
    // A wrapped-bcrypt login reaches the service: empty upgrade params is
    // the uniform 401 (throttle/audit path, not a wire 400), and
    // canonical-plus-extra upgrades the account atomically.
    {
      const { call, db, community } = await setup();
      const bcryptKey = `$2b$12$${'A'.repeat(53)}`;
      await db.insert(usersSqlite).values({
        email: 'wrapped@contract.test',
        username: 'contract_wrapped',
        emailNormalized: normalizeSearchText('wrapped@contract.test'),
        usernameNormalized: normalizeSearchText('contract_wrapped'),
        firstName: 'Wrapped',
        lastName: 'Contract',
        passwordHash: 'wrapped-seed-legacy-anchor',
        passwordAlgorithm: RAILS_BCRYPT_ALGORITHM,
        passwordSalt: bcryptKey.slice(7, 29),
        passwordParams: JSON.stringify({ cost: 12 }),
        passwordVerifier: sha256Of(new TextEncoder().encode(bcryptKey)),
        role: 'member',
        communityId: community!.id,
        isActive: true,
      });
      const rejected = await call('POST', '/v2/auth/login', {
        body: {
          identifier: 'contract_wrapped',
          derivedKey: bcryptKey,
          upgrade: material({}),
        },
      });
      expect(await errorOf(rejected)).toBe('Invalid credentials');
      await check(rejected, 'POST', '/v2/auth/login', 401);
      const upgradedKey = makeDerivedKey();
      await check(
        await call('POST', '/v2/auth/login', {
          body: {
            identifier: 'contract_wrapped',
            derivedKey: bcryptKey,
            upgrade: {
              ...material({ ...canonical, extra: 1 }),
              derivedKey: upgradedKey,
            },
          },
        }),
        'POST',
        '/v2/auth/login',
        200
      );
      const rows = await db.select().from(usersSqlite);
      const row = rows.find((user) => user.username === 'contract_wrapped');
      expect(row?.passwordAlgorithm).toBe(ARGON2ID_ALGORITHM);
      expect(JSON.parse(row?.passwordParams ?? '{}')).toEqual(canonical);
      await check(
        await call('POST', '/v2/auth/login', {
          body: { identifier: 'contract_wrapped', derivedKey: upgradedKey },
        }),
        'POST',
        '/v2/auth/login',
        200
      );
    }
    // Recovery redeem shares VerifierMaterialSchema: empty params is the
    // requirements 400 and does not consume the code; canonical-plus-extra
    // redeems the same code.
    {
      const { call, login, derivedKey } = await setup();
      const cookie = await login();
      const generated = await call('POST', '/v2/auth/recovery-codes', {
        cookie,
        body: { currentDerivedKey: derivedKey },
      });
      expect(generated.status).toBe(201);
      const codes = ((await generated.json()) as { data: { codes: string[] } })
        .data.codes;
      const emptyRedeem = await call('POST', '/v2/auth/recovery/redeem', {
        body: { code: codes[0]!, password: material({}) },
      });
      expect(await errorOf(emptyRedeem)).toBe(
        'Password does not meet requirements'
      );
      await check(emptyRedeem, 'POST', '/v2/auth/recovery/redeem', 400);
      await check(
        await call('POST', '/v2/auth/recovery/redeem', {
          body: {
            code: codes[0]!,
            password: material({ ...canonical, extra: 1 }),
          },
        }),
        'POST',
        '/v2/auth/recovery/redeem',
        200
      );
    }
    // The admin password reset shares the same schema: empty params is the
    // requirements 400, canonical-plus-extra resets (204).
    {
      const { call, login, addMember } = await setup();
      const cookie = await login();
      const member = await addMember();
      const reset = '/v2/users/:id/password-reset';
      const resetPath = `/v2/users/${member.id}/password-reset`;
      const emptyReset = await call('POST', resetPath, {
        cookie,
        body: material({}),
      });
      expect(await errorOf(emptyReset)).toBe(
        'Password does not meet requirements'
      );
      await check(emptyReset, 'POST', reset, 400);
      await check(
        await call('POST', resetPath, {
          cookie,
          body: material({ ...canonical, extra: 1 }),
        }),
        'POST',
        reset,
        204
      );
    }
  });

  it('prelogin bcrypt branch, unknown fake and null-field super_admin validate', async () => {
    const { call, db, community, addMember } = await setup();
    // A migrated wrapped-bcrypt account: prelogin serves its stored shape.
    await db.insert(usersSqlite).values({
      email: 'wrapped@contract.test',
      username: 'contract_wrapped',
      emailNormalized: normalizeSearchText('wrapped@contract.test'),
      usernameNormalized: normalizeSearchText('contract_wrapped'),
      firstName: 'Wrapped',
      lastName: 'Contract',
      // Prelogin reads only algorithm/salt/params; the legacy hash anchor
      // is never inspected on this path.
      passwordHash: 'wrapped-seed-legacy-anchor',
      passwordAlgorithm: RAILS_BCRYPT_ALGORITHM,
      passwordSalt: 'abcdefghijklmnopqrstuv',
      passwordParams: JSON.stringify({ cost: 12 }),
      passwordVerifier: 'a'.repeat(64),
      role: 'member',
      communityId: community!.id,
      isActive: true,
    });
    const bcryptPrelogin = await call('POST', '/v2/auth/prelogin', {
      body: { identifier: 'contract_wrapped' },
    });
    await check(bcryptPrelogin.clone(), 'POST', '/v2/auth/prelogin', 200);
    expect(await bcryptPrelogin.json()).toMatchObject({
      algorithm: RAILS_BCRYPT_ALGORITHM,
      params: { cost: 12 },
    });
    // An unknown identifier gets the deterministic Argon2id-shaped fake.
    await check(
      await call('POST', '/v2/auth/prelogin', {
        body: { identifier: 'nobody@contract.test' },
      }),
      'POST',
      '/v2/auth/prelogin',
      200
    );
    // A member-role profile validates against the same /me schema.
    const member = await addMember();
    await check(
      await call('GET', '/v2/auth/me', { cookie: member.cookie }),
      'GET',
      '/v2/auth/me',
      200
    );
    // A null-community super_admin with null email/displayName: login and
    // /me bodies carry the nulls the schema allows.
    const rootKey = makeDerivedKey();
    await db.insert(usersSqlite).values({
      email: null,
      username: 'contract_root',
      usernameNormalized: normalizeSearchText('contract_root'),
      firstName: 'Root',
      lastName: 'Contract',
      ...(await argon2Seed(rootKey)),
      role: 'super_admin',
      communityId: null,
      isActive: true,
    });
    const rootLogin = await call('POST', '/v2/auth/login', {
      body: { identifier: 'contract_root', derivedKey: rootKey },
    });
    await check(rootLogin.clone(), 'POST', '/v2/auth/login', 200);
    expect(await rootLogin.json()).toMatchObject({
      user: { role: 'super_admin', communityId: null, email: null },
    });
    const rootToken = /ts_session=([^;]+)/.exec(
      rootLogin.headers.get('set-cookie') ?? ''
    );
    await check(
      await call('GET', '/v2/auth/me', {
        cookie: `ts_session=${rootToken![1]}`,
      }),
      'GET',
      '/v2/auth/me',
      200
    );
  });

  it('prelogin, me, patch, logout and revoke answer as documented', async () => {
    const { call, login } = await setup();
    await check(
      await call('POST', '/v2/auth/prelogin', {
        body: { identifier: 'contract_admin' },
      }),
      'POST',
      '/v2/auth/prelogin',
      200
    );
    const cookie = await login();
    await check(
      await call('GET', '/v2/auth/me', { cookie }),
      'GET',
      '/v2/auth/me',
      200
    );
    await check(
      await call('PATCH', '/v2/auth/me', {
        cookie,
        body: { displayName: 'Contract Renamed' },
      }),
      'PATCH',
      '/v2/auth/me',
      200
    );
    await check(
      await call('POST', '/v2/auth/logout', { cookie }),
      'POST',
      '/v2/auth/logout',
      204
    );
    const cookieAgain = await login();
    await check(
      await call('POST', '/v2/auth/revoke', { cookie: cookieAgain }),
      'POST',
      '/v2/auth/revoke',
      204
    );
  });

  it('password change answers 200 as documented', async () => {
    const { call, login, derivedKey } = await setup();
    const cookie = await login();
    await check(
      await call('POST', '/v2/auth/password', {
        cookie,
        body: {
          currentDerivedKey: derivedKey,
          algorithm: ARGON2ID_ALGORITHM,
          salt: makeVerifierSalt(),
          params: JSON.parse(ARGON2ID_PARAMS_JSON) as Record<string, unknown>,
          derivedKey: makeDerivedKey(),
        },
      }),
      'POST',
      '/v2/auth/password',
      200
    );
  });

  it('recovery redeem answers 200 as documented', async () => {
    const { call, login, derivedKey } = await setup();
    const cookie = await login();
    const generated = await call('POST', '/v2/auth/recovery-codes', {
      cookie,
      body: { currentDerivedKey: derivedKey },
    });
    expect(generated.status).toBe(201);
    const codes = ((await generated.json()) as { data: { codes: string[] } })
      .data.codes;
    expect(codes.length).toBeGreaterThan(0);
    await check(
      await call('POST', '/v2/auth/recovery/redeem', {
        body: {
          code: codes[0]!,
          password: {
            algorithm: ARGON2ID_ALGORITHM,
            salt: makeVerifierSalt(),
            params: JSON.parse(ARGON2ID_PARAMS_JSON) as Record<string, unknown>,
            derivedKey: makeDerivedKey(),
          },
        },
      }),
      'POST',
      '/v2/auth/recovery/redeem',
      200
    );
  });

  it('public and protected reads, 404 and a 201 write', async () => {
    const { call, login } = await setup();
    const list = '/v2/public/communities';
    await check(await call('GET', list), 'GET', list, 200);
    await check(await call('GET', '/v2/stories'), 'GET', '/v2/stories', 401);
    const cookie = await login();
    await check(
      await call('GET', '/v2/stories', { cookie }),
      'GET',
      '/v2/stories',
      200
    );
    await check(
      await call('GET', '/v2/stories/999999', { cookie }),
      'GET',
      '/v2/stories/:id',
      404
    );
    const place = { cookie, body: { name: 'Contract Place' } };
    await check(
      await call('POST', '/v2/places', place),
      'POST',
      '/v2/places',
      201
    );
    await check(
      await call('POST', '/v2/places', { cookie, body: {} }),
      'POST',
      '/v2/places',
      400
    );
  });

  it('erasure is accepted with 202', async () => {
    const { call, login, derivedKey } = await setup();
    const cookie = await login();
    const t = '/v2/community/erasure';
    const body = { confirmFinality: true, currentDerivedKey: derivedKey };
    await check(await call('POST', t, { cookie, body }), 'POST', t, 202);
  });

  it('withdrawal is 200 for an admin and 202 for a steward member', async () => {
    const t = '/v2/community/withdrawal';
    const admin = await setup();
    const adminCookie = await admin.login();
    await check(
      await admin.call('POST', t, {
        cookie: adminCookie,
        body: { currentDerivedKey: admin.derivedKey },
      }),
      'POST',
      t,
      200
    );
    const { call, login, derivedKey, addMember } = await setup();
    const cookie = await login();
    const member = await addMember();
    const designated = await call('PUT', '/v2/community/steward', {
      cookie,
      body: { stewardUserId: member.id, currentDerivedKey: derivedKey },
    });
    expect(designated.status).toBe(200);
    await check(
      await call('POST', t, {
        cookie: member.cookie,
        body: { currentDerivedKey: member.derivedKey },
      }),
      'POST',
      t,
      202
    );
  });

  it('export is rate limited with 429', async () => {
    const { call, login } = await setup();
    const cookie = await login();
    const t = '/v2/community/export';
    const statuses: number[] = [];
    for (let i = 0; i < 8 && !statuses.includes(429); i += 1) {
      const res = await call('POST', t, { cookie });
      statuses.push(res.status);
      expect(Object.keys(operationFor('POST', t).responses)).toContain(
        String(res.status)
      );
    }
    expect(statuses).toContain(429);
  });

  it('password reset answers 204 and import discard 200, as documented', async () => {
    const { app, call, login, addMember } = await setup();
    const cookie = await login();
    const member = await addMember();
    const reset = '/v2/users/:id/password-reset';
    await check(
      await call('POST', `/v2/users/${member.id}/password-reset`, {
        cookie,
        body: {
          algorithm: ARGON2ID_ALGORITHM,
          salt: makeVerifierSalt(),
          params: JSON.parse(ARGON2ID_PARAMS_JSON),
          derivedKey: makeDerivedKey(),
        },
      }),
      'POST',
      reset,
      204
    );
    const form = new FormData();
    form.set('kind', 'places');
    form.set(
      'file',
      new File(['name,region\nContract Place,North\n'], 'places.csv', {
        type: 'text/csv',
      })
    );
    const preview = await app.request(`${ORIGIN}/v2/imports/preview`, {
      method: 'POST',
      headers: { cookie, 'x-forwarded-for': '198.51.100.20' },
      body: form,
    });
    await check(preview.clone(), 'POST', '/v2/imports/preview', 201);
    const manifest = (await preview.json()) as {
      data: { id: number | string };
    };
    await check(
      await call('DELETE', `/v2/imports/${manifest.data.id}`, { cookie }),
      'DELETE',
      '/v2/imports/:id',
      200
    );
  });

  it('Explore 404 carries message and validates against ExploreError', async () => {
    const { call } = await setup();
    const t = '/explore/media/:fileId';
    const res = await call('GET', '/explore/media/1');
    const body = (await res.clone().json()) as Record<string, unknown>;
    expect(body).toHaveProperty('message');
    await check(res, 'GET', t, 404);
    const ref = operationFor('GET', t).responses['404']?.content?.[
      'application/json'
    ]?.schema;
    expect(ref).toEqual({ $ref: '#/components/schemas/ExploreError' });
  });

  it('direct upload completion answers 201 as documented', async () => {
    const { app, call, login } = await setup();
    const cookie = await login();
    const bytes = new Uint8Array(1024);
    bytes.set(
      [0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d],
      0
    );
    const sha256 = sha256Of(bytes);
    const created = await call('POST', '/v2/media/uploads', {
      cookie,
      body: {
        filename: 'clip.mp4',
        contentType: 'video/mp4',
        size: bytes.byteLength,
        sha256,
        partSha256: [sha256],
      },
    });
    await check(created.clone(), 'POST', '/v2/media/uploads', 201);
    const session = DirectUploadSessionResponseSchema.parse(
      await created.json()
    ).data;
    const target = session.parts[0]!;
    const put = await app.request(target.url, {
      method: 'PUT',
      headers: {
        ...target.headers,
        cookie,
        'content-length': String(bytes.byteLength),
      },
      body: bytes,
    });
    expect(put.status).toBe(200);
    await check(
      put.clone(),
      'PUT',
      '/v2/media/uploads/:id/parts/:partNumber',
      200
    );
    const etag = put.headers.get('etag')!.replace(/"/g, '');
    // Presign takes no body and re-issues the create route's session schema.
    const presigned = await call(
      'POST',
      `/v2/media/uploads/${session.id}/parts/presign`,
      { cookie }
    );
    await check(
      presigned.clone(),
      'POST',
      '/v2/media/uploads/:id/parts/presign',
      200
    );
    expect(
      DirectUploadSessionResponseSchema.parse(await presigned.json()).data.id
    ).toBe(session.id);
    const t = '/v2/media/uploads/:id/complete';
    const done = await call(
      'POST',
      `/v2/media/uploads/${session.id}/complete`,
      {
        cookie,
        body: { parts: [{ partNumber: 1, etag }] },
      }
    );
    await check(done.clone(), 'POST', t, 201);
    const mediaId = ((await done.json()) as { data: { id: string } }).data.id;
    const media = await call('GET', `/v2/media/${mediaId}`, { cookie });
    expect(media.status).toBe(200);
    const mediaOp = operationFor('GET', '/v2/media/:id');
    expect(Object.keys(mediaOp.responses['200']?.content ?? {})).toEqual([
      '*/*',
    ]);
    expect(media.headers.get('content-type')).not.toContain('application/json');
    expect(new Uint8Array(await media.arrayBuffer())).toEqual(bytes);
  });

  it('every error body shape the app returns matches its documented schema', () => {
    const plan = {
      statementCount: 1200,
      maxBoundParams: 8,
      maxStatementBytes: 400,
      estimatedRowsWritten: 1200,
      withinD1Budget: false,
    };
    const d1 = {
      error: 'Import exceeds the 1000 statement budget',
      code: 'd1_budget_exceeded',
      details: {
        commitPlan: plan,
        violations: [
          {
            limit: 'max_statements',
            actual: 1200,
            max: 1000,
            message: 'Too many',
          },
        ],
        alternatives: 'Use the field kit',
      },
    };
    const validation = {
      error: 'Invalid request',
      details: { fields: [{ path: 'name', message: 'Required' }] },
    };
    const shapes: Array<{
      shape: string;
      method: string;
      route: string;
      status: number;
      body: unknown;
      valid: boolean;
    }> = [
      {
        shape: '{error}',
        method: 'GET',
        route: '/v2/stories/:id',
        status: 404,
        body: { error: 'Not found' },
        valid: true,
      },
      {
        shape: '{error, code}',
        method: 'POST',
        route: '/v2/community/export',
        status: 409,
        body: {
          error: 'Export already in progress',
          code: 'export_in_progress',
        },
        valid: true,
      },
      {
        shape: '{error} 501/410',
        method: 'DELETE',
        route: '/v2/media/uploads/:id',
        status: 501,
        body: { error: 'Direct upload is not available on this deployment' },
        valid: true,
      },
      {
        shape: 'validation {error, details.fields}',
        method: 'POST',
        route: '/v2/places',
        status: 400,
        body: validation,
        valid: true,
      },
      {
        shape: 'validation 422',
        method: 'PUT',
        route: '/v2/community/map-config',
        status: 422,
        body: validation,
        valid: true,
      },
      {
        shape: 'd1_budget_exceeded preview',
        method: 'POST',
        route: '/v2/imports/preview',
        status: 422,
        body: d1,
        valid: true,
      },
      {
        shape: 'd1_budget_exceeded commit',
        method: 'POST',
        route: '/v2/imports/:id/commit',
        status: 422,
        body: d1,
        valid: true,
      },
      {
        shape: 'validation on imports 422',
        method: 'POST',
        route: '/v2/imports/preview',
        status: 422,
        body: validation,
        valid: true,
      },
      {
        shape: 'Explore {error, message}',
        method: 'GET',
        route: '/explore/media/:fileId',
        status: 404,
        body: {
          error: 'Not Found',
          message: 'The requested resource could not be found.',
        },
        valid: true,
      },
      {
        shape: 'Explore {error}',
        method: 'GET',
        route: '/explore/communities/:slug',
        status: 404,
        body: { error: 'Community Not Found' },
        valid: true,
      },
      // The V2 envelope forbids Explore's message, and d1 is only for imports.
      {
        shape: 'message outside Explore',
        method: 'GET',
        route: '/v2/stories/:id',
        status: 404,
        body: { error: 'Not Found', message: 'x' },
        valid: false,
      },
      {
        shape: 'd1 outside imports',
        method: 'POST',
        route: '/v2/places',
        status: 422,
        body: d1,
        valid: false,
      },
    ];
    for (const { shape, method, route, status, body, valid } of shapes) {
      const schema = operationFor(method, route).responses[String(status)]
        ?.content?.['application/json']?.schema;
      expect(schema, `${shape}: ${method} ${route} ${status}`).toBeDefined();
      const parsed = z
        .fromJSONSchema(inlineRefs(schema) as never)
        .safeParse(body);
      expect(parsed.success, shape).toBe(valid);
    }
  });

  it('documents 501 on every upload route that needs the S3 adapter', () => {
    for (const [method, route] of [
      ['POST', '/v2/media/uploads'],
      ['POST', '/v2/media/uploads/:id/parts/presign'],
      ['POST', '/v2/media/uploads/:id/complete'],
      ['DELETE', '/v2/media/uploads/:id'],
    ] as const)
      expect(
        Object.keys(operationFor(method, route).responses),
        route
      ).toContain('501');
  });

  it('documents request body requirement and 206 ranges', () => {
    const body = (method: string, template: string) =>
      (
        operationFor(method, template) as unknown as {
          requestBody?: { required: boolean };
        }
      ).requestBody;
    expect(body('POST', '/v2/community/export')?.required).toBe(false);
    expect(body('PUT', '/v2/community/map-config')?.required).toBe(true);
    expect(
      Object.keys(operationFor('GET', '/v2/media/:id').responses)
    ).toContain('206');
    // Range failures (media-stream-response.ts, community-export.service.ts)
    // carry no body, so no content is documented for 416.
    for (const route of [
      '/v2/media/:id',
      '/v2/community/export/download/:token',
    ]) {
      const responses = operationFor('GET', route).responses;
      expect(responses['416'], route).toBeDefined();
      expect(responses['416']?.content, route).toBeUndefined();
      expect(responses['206']?.content, route).toBeDefined();
      expect(responses['200']?.content, route).toBeDefined();
    }
    const binary = { schema: { type: 'string', format: 'binary' } };
    const exact = (route: string, status: string) =>
      operationFor('GET', route).responses[status]?.content;
    for (const route of [
      '/v2/media/:id',
      '/v2/public/communities/:slug/media/:fileId',
      '/explore/media/:fileId',
    ]) {
      expect(exact(route, '200'), route).toEqual({ '*/*': binary });
      expect(exact(route, '206'), route).toEqual({ '*/*': binary });
    }
    const download = '/v2/community/export/download/:token';
    expect(exact(download, '200')).toEqual({
      'application/zip': binary,
      'application/json': { schema: { type: 'object' } },
    });
    // A range of the JSON manifest is a byte fragment, not a JSON document.
    expect(exact(download, '206')).toEqual({
      'application/zip': binary,
      'application/json': binary,
    });
    const mounted = new Set(mountedRouteKeys());
    for (const key of OPTIONAL_BODY)
      expect(mounted.has(key), `${key} is not mounted`).toBe(true);
  });

  // #148 S2: mutations that take no body at all (`src/routes/*.hono.ts`
  // handlers above): logout/revoke (S1), the DELETEs, login-code issue,
  // import commit and part presign (both act on the path id only). Every
  // other mutation must document a request schema — that count is the
  // "17 missing" gap from the audit and must stay 0.
  const BODYLESS_MUTATIONS = new Set([
    'POST /v2/auth/logout',
    'POST /v2/auth/revoke',
    'POST /v2/imports/{id}/commit',
    'POST /v2/users/{id}/login-codes',
    'POST /v2/media/uploads/{id}/parts/presign',
    'DELETE /v2/admin/communities/{id}',
    'DELETE /v2/attachments/{id}',
    'DELETE /v2/imports/{id}',
    'DELETE /v2/media/{id}',
    'DELETE /v2/media/uploads/{id}',
    'DELETE /v2/places/{id}',
    'DELETE /v2/speakers/{id}',
    'DELETE /v2/stories/{id}',
    'DELETE /v2/stories/{id}/external-links/{linkId}',
    'DELETE /v2/users/{id}/sessions/{handle}',
  ]);

  it('every mutation that takes a body documents a request schema', () => {
    const missing: string[] = [];
    for (const [template, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (method === 'get') continue;
        const label = `${method.toUpperCase()} ${template}`;
        const requestBody = (
          op as unknown as {
            requestBody?: {
              content: Record<string, { schema?: unknown }>;
            };
          }
        ).requestBody;
        if (BODYLESS_MUTATIONS.has(label)) {
          expect(requestBody, `${label} takes no body`).toBeUndefined();
          continue;
        }
        const schemas = Object.values(requestBody?.content ?? {}).filter(
          (entry) => entry.schema !== undefined
        );
        if (schemas.length === 0) missing.push(label);
        const mappedKey = `${method.toUpperCase()} ${template.replace(/\{([^}]+)\}/g, ':$1')}`;
        expect(
          SCHEMA_MAP[mappedKey]?.request,
          `${label} mapped request schema`
        ).toBeDefined();
      }
    }
    expect(missing, 'mutations without a request schema').toEqual([]);
  });

  it('S2 JSON mutations: emitted and mapped schemas agree on samples', () => {
    const verifier = {
      algorithm: ARGON2ID_ALGORITHM,
      salt: makeVerifierSalt(),
      params: JSON.parse(ARGON2ID_PARAMS_JSON) as Record<string, unknown>,
      derivedKey: makeDerivedKey(),
    };
    const fileId = '11111111-1111-4111-8111-111111111111';
    const valid: Array<[string, string, unknown]> = [
      [
        'POST',
        '/v2/users',
        {
          username: 'contract_new',
          email: 'new@contract.test',
          role: 'member',
          password: verifier,
        },
      ],
      [
        'PATCH',
        '/v2/users/:id',
        { displayName: 'Contract Renamed', role: 'editor' },
      ],
      ['POST', '/v2/users/:id/password-reset', verifier],
      [
        'POST',
        '/v2/attachments',
        { fileId, ownerType: 'story', ownerId: 1, role: 'story_media' },
      ],
      [
        'PATCH',
        '/v2/attachments/reorder',
        {
          ownerType: 'story',
          ownerId: 1,
          role: 'story_media',
          attachmentIds: [2, 1],
        },
      ],
    ];
    for (const [method, template, sample] of valid) {
      const label = `${method} ${template}`;
      const op = operationFor(method, template) as unknown as {
        requestBody?: {
          required: boolean;
          content: Record<string, { schema?: unknown }>;
        };
      };
      const emitted = op.requestBody?.content['application/json']?.schema;
      expect(emitted, `${label} request schema`).toBeDefined();
      expect(op.requestBody?.required, label).toBe(true);
      const parsed = z
        .fromJSONSchema(inlineRefs(emitted) as never)
        .safeParse(sample);
      expect(
        parsed.success ? 'valid' : JSON.stringify(parsed.error.issues),
        `${label} emitted request schema`
      ).toBe('valid');
      expect(SCHEMA_MAP[label]!.request!.safeParse(sample).success, label).toBe(
        true
      );
    }
    const invalid: Array<[string, string, unknown, string]> = [
      ['POST', '/v2/users', {}, 'missing required fields'],
      [
        'POST',
        '/v2/users',
        { username: 'contract_new', email: 'not-an-email', role: 'member' },
        'malformed email',
      ],
      [
        'POST',
        '/v2/users',
        {
          username: 'contract_new',
          email: 'n@contract.test',
          role: 'super_admin',
        },
        'role outside the managed enum',
      ],
      [
        'POST',
        '/v2/users',
        {
          username: 'contract_new',
          email: 'n@contract.test',
          role: 'member',
          extra: 1,
        },
        'unrecognized field',
      ],
      [
        'PATCH',
        '/v2/users/:id',
        { role: 'elder' },
        'role outside the managed enum',
      ],
      [
        'POST',
        '/v2/users/:id/password-reset',
        { ...verifier, derivedKey: 'zz' },
        'malformed derivedKey',
      ],
      ['POST', '/v2/attachments', {}, 'missing required fields'],
      [
        'POST',
        '/v2/attachments',
        {
          fileId: 'not-a-uuid',
          ownerType: 'story',
          ownerId: 1,
          role: 'story_media',
        },
        'malformed fileId',
      ],
      [
        'POST',
        '/v2/attachments',
        {
          fileId,
          ownerType: 'story',
          ownerId: 1,
          role: 'story_media',
          ordinal: -1,
        },
        'negative ordinal',
      ],
      [
        'PATCH',
        '/v2/attachments/reorder',
        {
          ownerType: 'story',
          ownerId: 1,
          role: 'story_media',
          attachmentIds: [],
        },
        'empty attachmentIds',
      ],
    ];
    for (const [method, template, sample, label] of invalid) {
      const op = operationFor(method, template) as unknown as {
        requestBody?: { content: Record<string, { schema?: unknown }> };
      };
      const emitted = op.requestBody?.content['application/json']?.schema;
      expect(
        z.fromJSONSchema(inlineRefs(emitted) as never).safeParse(sample)
          .success,
        `${method} ${template} emitted: ${label}`
      ).toBe(false);
      expect(
        SCHEMA_MAP[`${method} ${template}`]!.request!.safeParse(sample).success,
        `${method} ${template} mapped: ${label}`
      ).toBe(false);
    }
    // Refinement-only rules the JSON Schema conversion drops (the same
    // split the existing patch schemas carry): runtime rejects, emitted
    // accepts. Asserted here so the divergence stays explicit, not silent.
    const refinementOnly: Array<[string, string, unknown, string]> = [
      ['PATCH', '/v2/users/:id', {}, 'empty patch'],
      [
        'POST',
        '/v2/attachments',
        { fileId, ownerType: 'place', ownerId: 1, role: 'story_media' },
        'role/ownerType mismatch',
      ],
      [
        'PATCH',
        '/v2/attachments/reorder',
        {
          ownerType: 'story',
          ownerId: 1,
          role: 'story_media',
          attachmentIds: [1, 1],
        },
        'duplicate attachmentIds',
      ],
    ];
    for (const [method, template, sample, label] of refinementOnly) {
      const op = operationFor(method, template) as unknown as {
        requestBody?: { content: Record<string, { schema?: unknown }> };
      };
      const emitted = op.requestBody?.content['application/json']?.schema;
      expect(
        z.fromJSONSchema(inlineRefs(emitted) as never).safeParse(sample)
          .success,
        `${method} ${template} emitted: ${label}`
      ).toBe(true);
      expect(
        SCHEMA_MAP[`${method} ${template}`]!.request!.safeParse(sample).success,
        `${method} ${template} mapped: ${label}`
      ).toBe(false);
    }
  });

  it('binary and multipart bodies declare content types and parameters', async () => {
    const requestOf = (method: string, template: string) =>
      operationFor(method, template) as unknown as {
        parameters?: Array<{
          name: string;
          in: string;
          required: boolean;
        }>;
        requestBody?: {
          required: boolean;
          content: Record<
            string,
            {
              schema?: unknown;
              encoding?: Record<string, { contentType?: string }>;
            }
          >;
        };
      };
    // POST /v2/media: the Content-Type header *is* the declared media type
    // the runtime sniffs against, so the documented content types are the
    // supported media types themselves (an `application/octet-stream`
    // declaration would be rejected by the service), not a generic binary.
    const media = requestOf('POST', '/v2/media');
    expect(Object.keys(media.requestBody!.content).sort()).toEqual(
      Object.keys(MEDIA_MIME_RULES).sort()
    );
    for (const entry of Object.values(media.requestBody!.content))
      expect(entry.schema).toEqual({ type: 'string', format: 'binary' });
    const mediaQuery = (media.parameters ?? [])
      .filter((p) => p.in === 'query')
      .map((p) => p.name);
    expect(new Set(mediaQuery)).toEqual(ALLOWED_UPLOAD_FIELDS);
    expect(
      media.parameters?.find((p) => p.in === 'query' && p.name === 'filename')
        ?.required
    ).toBe(true);
    expect(
      media.parameters?.find(
        (p) => p.in === 'header' && p.name === 'x-content-sha256'
      )?.required
    ).toBe(true);
    // PUT one direct-upload part: opaque part bytes, digest + exact length.
    const part = requestOf('PUT', '/v2/media/uploads/:id/parts/:partNumber');
    expect(Object.keys(part.requestBody!.content)).toEqual([
      'application/octet-stream',
    ]);
    expect(Object.values(part.requestBody!.content)[0]?.schema).toEqual({
      type: 'string',
      format: 'binary',
    });
    expect(
      part.parameters?.find(
        (p) => p.in === 'header' && p.name === 'x-amz-checksum-sha256'
      )?.required
    ).toBe(true);
    expect(
      part.parameters?.find(
        (p) => p.in === 'header' && p.name === 'Content-Length'
      )?.required
    ).toBe(true);
    // POST /v2/imports/preview: multipart form with the CSV `file` part.
    // The part is binary, so the OpenAPI default would send it as
    // `application/octet-stream` — which the server rejects. The emitted
    // encoding must declare every content type the service accepts.
    const preview = requestOf('POST', '/v2/imports/preview');
    expect(Object.keys(preview.requestBody!.content)).toEqual([
      'multipart/form-data',
    ]);
    const previewContent = preview.requestBody!.content['multipart/form-data']!;
    const declaredFileTypes = (
      previewContent.encoding?.['file']?.contentType ?? ''
    )
      .split(',')
      .map((type) => type.trim())
      .filter(Boolean);
    expect(declaredFileTypes).toEqual([...ALLOWED_CSV_MIME_TYPES]);
    expect(declaredFileTypes).not.toContain('application/octet-stream');
    // The `media` parts are validated the same way (`validateMediaHeaderBytes`
    // against `MEDIA_MIME_RULES`), so their encoding must declare the media
    // types the service accepts too, not the `application/octet-stream`
    // default a generator would otherwise emit for a binary part.
    const declaredMediaTypes = (
      previewContent.encoding?.['media']?.contentType ?? ''
    )
      .split(',')
      .map((type) => type.trim())
      .filter(Boolean);
    expect(declaredMediaTypes).toEqual(Object.keys(MEDIA_MIME_RULES));
    expect(declaredMediaTypes).not.toContain('application/octet-stream');
    expect(previewContent.encoding).toEqual({
      file: { contentType: [...ALLOWED_CSV_MIME_TYPES].join(', ') },
      media: { contentType: Object.keys(MEDIA_MIME_RULES).join(', ') },
    });
    const previewSchema = previewContent.schema as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(previewSchema.properties).sort()).toEqual(
      [
        'audienceMapping',
        'duplicateStrategy',
        'file',
        'kind',
        'listDelimiter',
        'mappings',
        'media',
        'mediaFileIds',
      ].sort()
    );
    expect([...(previewSchema.required ?? [])].sort()).toEqual([
      'file',
      'kind',
    ]);
    const previewSample = {
      kind: 'places',
      file: 'places.csv',
      duplicateStrategy: 'skip',
      mappings: '{"name":"name"}',
    };
    expect(
      z
        .fromJSONSchema(inlineRefs(previewSchema) as never)
        .safeParse(previewSample).success,
      'preview emitted sample'
    ).toBe(true);
    expect(
      SCHEMA_MAP['POST /v2/imports/preview']!.request!.safeParse(previewSample)
        .success,
      'preview mapped sample'
    ).toBe(true);
    expect(
      SCHEMA_MAP['POST /v2/imports/preview']!.request!.safeParse({
        kind: 'bogus',
        file: 'places.csv',
      }).success,
      'preview mapped invalid kind'
    ).toBe(false);
    // The plain-string sample above only exercises the JSON-schema shape;
    // send a real multipart preview whose `file` part carries the first
    // declared encoding type and whose `media` part carries one of the
    // declared media encoding types, so a defaulted
    // `application/octet-stream` declaration would fail here with 400
    // ('Unsupported CSV Content-Type'; 'Unsupported media Content-Type'
    // from `validateMediaHeaderBytes` on Node).
    const { app, login } = await setup();
    const cookie = await login();
    const form = new FormData();
    form.set('kind', previewSample.kind);
    form.set('duplicateStrategy', previewSample.duplicateStrategy);
    form.set('mappings', previewSample.mappings);
    form.set(
      'file',
      new File(
        ['name,photo\nContract Place,contract-pic.png\n'],
        'places.csv',
        {
          type: declaredFileTypes[0]!,
        }
      )
    );
    const sent = form.get('file') as File;
    expect(sent.type).toBe(declaredFileTypes[0]);
    const mediaType = 'image/png';
    expect(declaredMediaTypes).toContain(mediaType);
    const pngBytes = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    ]);
    form.append(
      'media',
      new File([pngBytes], 'contract-pic.png', { type: mediaType })
    );
    const sentMedia = form.get('media') as File;
    expect(sentMedia.type).toBe(mediaType);
    const previewRes = await app.request(`${ORIGIN}/v2/imports/preview`, {
      method: 'POST',
      headers: { cookie, 'x-forwarded-for': '198.51.100.20' },
      body: form,
    });
    await check(previewRes.clone(), 'POST', '/v2/imports/preview', 201);
  });

  it('user create, patch and login-code answer as documented', async () => {
    const { call, login } = await setup();
    const cookie = await login();
    const created = await call('POST', '/v2/users', {
      cookie,
      body: {
        username: 'contract_new',
        email: 'new@contract.test',
        role: 'member',
      },
    });
    await check(created.clone(), 'POST', '/v2/users', 201);
    const id = ((await created.json()) as { data: { id: number } }).data.id;
    await check(
      await call('PATCH', `/v2/users/${id}`, {
        cookie,
        body: { displayName: 'Contract New' },
      }),
      'PATCH',
      '/v2/users/:id',
      200
    );
    await check(
      await call('POST', `/v2/users/${id}/login-codes`, { cookie }),
      'POST',
      '/v2/users/:id/login-codes',
      201
    );
  });

  it('media upload, attachments and import commit answer as documented', async () => {
    const { app, call, login } = await setup();
    const cookie = await login();
    const bytes = new Uint8Array(1024);
    bytes.set(
      [0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d],
      0
    );
    const uploaded = await app.request(`${ORIGIN}/v2/media?filename=clip.mp4`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'video/mp4',
        'content-length': String(bytes.byteLength),
        'x-content-sha256': sha256Of(bytes),
      },
      body: bytes,
    });
    // The 201 body is the MediaUploadResponse shape documented on this
    // route (schema-map.ts) as well as on direct-upload complete.
    await check(uploaded.clone(), 'POST', '/v2/media', 201);
    const fileId = MediaUploadResponseSchema.parse(await uploaded.json()).data
      .id;
    await check(
      await call('GET', `/v2/media/${fileId}/metadata`, { cookie }),
      'GET',
      '/v2/media/:id/metadata',
      200
    );
    const story = await call('POST', '/v2/stories', {
      cookie,
      body: { title: 'Contract Story' },
    });
    await check(story.clone(), 'POST', '/v2/stories', 201);
    const storyId = ((await story.json()) as { data: { id: number } }).data.id;
    const attachment = await call('POST', '/v2/attachments', {
      cookie,
      body: {
        fileId,
        ownerType: 'story',
        ownerId: storyId,
        role: 'story_media',
      },
    });
    await check(attachment.clone(), 'POST', '/v2/attachments', 201);
    const attachmentId = ((await attachment.json()) as { data: { id: number } })
      .data.id;
    await check(
      await call('PATCH', '/v2/attachments/reorder', {
        cookie,
        body: {
          ownerType: 'story',
          ownerId: storyId,
          role: 'story_media',
          attachmentIds: [attachmentId],
        },
      }),
      'PATCH',
      '/v2/attachments/reorder',
      200
    );
    const form = new FormData();
    form.set('kind', 'places');
    form.set(
      'file',
      new File(['name,region\nContract Place,North\n'], 'places.csv', {
        type: 'text/csv',
      })
    );
    const preview = await app.request(`${ORIGIN}/v2/imports/preview`, {
      method: 'POST',
      headers: { cookie, 'x-forwarded-for': '198.51.100.20' },
      body: form,
    });
    await check(preview.clone(), 'POST', '/v2/imports/preview', 201);
    const manifest = (await preview.json()) as {
      data: { id: number | string };
    };
    // Commit takes no body and answers the preview's detail schema.
    const committed = await call(
      'POST',
      `/v2/imports/${manifest.data.id}/commit`,
      { cookie }
    );
    await check(committed.clone(), 'POST', '/v2/imports/:id/commit', 200);
    expect(
      ImportManifestDetailResponseSchema.parse(await committed.json()).data
        .status
    ).toBe('committed');
  });

  it('health, ready, community reads, users, story associations and Explore answer as documented', async () => {
    const { call, login } = await setup();
    await check(await call('GET', '/health'), 'GET', '/health', 200);
    await check(await call('GET', '/ready'), 'GET', '/ready', 200);
    const cookie = await login();
    const me = await call('GET', '/v2/auth/me', { cookie });
    await check(me.clone(), 'GET', '/v2/auth/me', 200);
    const adminId = ((await me.json()) as { user: { id: number } }).user.id;

    const placeRes = await call('POST', '/v2/places', {
      cookie,
      body: {
        name: 'Contract Place',
        region: 'North',
        latitude: 1.5,
        longitude: 2.5,
      },
    });
    await check(placeRes.clone(), 'POST', '/v2/places', 201);
    const placeId = ((await placeRes.json()) as { data: { id: number } }).data
      .id;
    await check(
      await call('GET', '/v2/places', { cookie }),
      'GET',
      '/v2/places',
      200
    );
    await check(
      await call('GET', `/v2/places/${placeId}`, { cookie }),
      'GET',
      '/v2/places/:id',
      200
    );

    const speakerRes = await call('POST', '/v2/speakers', {
      cookie,
      body: { name: 'Contract Speaker' },
    });
    await check(speakerRes.clone(), 'POST', '/v2/speakers', 201);
    const speakerId = ((await speakerRes.json()) as { data: { id: number } })
      .data.id;
    await check(
      await call('GET', '/v2/speakers', { cookie }),
      'GET',
      '/v2/speakers',
      200
    );
    await check(
      await call('GET', `/v2/speakers/${speakerId}`, { cookie }),
      'GET',
      '/v2/speakers/:id',
      200
    );

    await check(
      await call('GET', '/v2/users', { cookie }),
      'GET',
      '/v2/users',
      200
    );
    await check(
      await call('GET', `/v2/users/${adminId}`, { cookie }),
      'GET',
      '/v2/users/:id',
      200
    );
    await check(
      await call('GET', `/v2/users/${adminId}/sessions`, { cookie }),
      'GET',
      '/v2/users/:id/sessions',
      200
    );

    const storyRes = await call('POST', '/v2/stories', {
      cookie,
      body: {
        title: 'Contract Public Story',
        visibility: 'public',
        placeIds: [placeId],
        speakerIds: [speakerId],
        interviewLocationId: placeId,
        interviewerId: speakerId,
      },
    });
    await check(storyRes.clone(), 'POST', '/v2/stories', 201);
    const storyId = ((await storyRes.json()) as { data: { id: number } }).data
      .id;
    await check(
      await call('PUT', `/v2/stories/${storyId}/places`, {
        cookie,
        body: { placeIds: [placeId] },
      }),
      'PUT',
      '/v2/stories/:id/places',
      200
    );
    await check(
      await call('PUT', `/v2/stories/${storyId}/speakers`, {
        cookie,
        body: { speakerIds: [speakerId] },
      }),
      'PUT',
      '/v2/stories/:id/speakers',
      200
    );
    const linkIds: number[] = [];
    for (const url of [
      'https://example.test/one',
      'https://example.test/two',
    ]) {
      const linkRes = await call(
        'POST',
        `/v2/stories/${storyId}/external-links`,
        { cookie, body: { url } }
      );
      await check(
        linkRes.clone(),
        'POST',
        '/v2/stories/:id/external-links',
        201
      );
      linkIds.push(
        ((await linkRes.json()) as { data: { id: number } }).data.id
      );
    }
    await check(
      await call('PATCH', `/v2/stories/${storyId}/external-links/reorder`, {
        cookie,
        body: { linkIds: [...linkIds].reverse() },
      }),
      'PATCH',
      '/v2/stories/:id/external-links/reorder',
      200
    );

    // Explore reads are anonymous public projections of the same story.
    await check(
      await call('GET', '/explore/communities'),
      'GET',
      '/explore/communities',
      200
    );
    await check(
      await call('GET', '/explore/communities/contract-alpha'),
      'GET',
      '/explore/communities/:slug',
      200
    );
    await check(
      await call('GET', '/explore/communities/contract-alpha/stories'),
      'GET',
      '/explore/communities/:slug/stories',
      200
    );
    await check(
      await call(
        'GET',
        `/explore/communities/contract-alpha/stories/${storyId}`
      ),
      'GET',
      '/explore/communities/:slug/stories/:storyId',
      200
    );
    await check(
      await call(
        'GET',
        `/explore/communities/contract-alpha/places/${placeId}`
      ),
      'GET',
      '/explore/communities/:slug/places/:placeId',
      200
    );
  });

  it('admin erasures answer as documented', async () => {
    const { call, db, community } = await setup({
      erasureStore: {
        list: async () => [
          {
            communityId: community!.id,
            requestId: crypto.randomUUID(),
            outcome: 'completed' as const,
            requestedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            requestingActorId: 1,
          },
        ],
        write: async () => {},
      },
    });
    const rootKey = makeDerivedKey();
    await db.insert(usersSqlite).values({
      email: null,
      username: 'contract_root',
      usernameNormalized: normalizeSearchText('contract_root'),
      firstName: 'Root',
      lastName: 'Contract',
      ...(await argon2Seed(rootKey)),
      role: 'super_admin',
      communityId: null,
      isActive: true,
    });
    const loginRes = await call('POST', '/v2/auth/login', {
      body: { identifier: 'contract_root', derivedKey: rootKey },
    });
    expect(loginRes.status).toBe(200);
    const token = /ts_session=([^;]+)/.exec(
      loginRes.headers.get('set-cookie') ?? ''
    );
    await check(
      await call('GET', '/v2/admin/erasures', {
        cookie: `ts_session=${token![1]}`,
      }),
      'GET',
      '/v2/admin/erasures',
      200
    );
  });

  it('security flags and statuses hold for every operation anonymously', async () => {
    const { call } = await setup();
    let checked = 0;
    for (const [template, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const path = template.replace(/\{[^}]+\}/g, '1');
        const res = await call(method.toUpperCase(), path);
        const label = `${method.toUpperCase()} ${template}`;
        if (op.security.length > 0) expect(res.status, label).toBe(401);
        else expect(res.status, `${label} needs no session`).not.toBe(401);
        expect(res.status, `${label} must not crash`).not.toBe(500);
        expect(Object.keys(op.responses), label).toContain(String(res.status));
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(80);
  });
});
