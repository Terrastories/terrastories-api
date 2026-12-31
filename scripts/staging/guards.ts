/**
 * Guard logic for the staging kit (provision.sh, load-community.sh, smoke.sh).
 * Pure functions are exported for tests; the CLI at the bottom is what the
 * shell scripts call. Nothing here talks to Cloudflare and nothing is printed
 * beyond the verdict (never credentials or account listings).
 *
 * CLI (exit 0 ok, 1 refused, 2 usage):
 *   tsx guards.ts name <resource-name>...      every name starts with the prefix
 *   tsx guards.ts account <expected-id>        reads `wrangler whoami` text on stdin
 *   tsx guards.ts account-config <expected-id> <wrangler.jsonc>...
 *                                              no config names another account_id
 *   tsx guards.ts crons <wrangler.jsonc> <env> [other-crons] [free|paid]
 *                                              cron triggers within the plan limit
 *   tsx guards.ts d1-size <bytes> [free|paid]  D1 database within the plan headroom
 *   tsx guards.ts d1-size --json [free|paid]   stdin: `wrangler d1 info --json` within the plan headroom
 *   tsx guards.ts d1-id <wrangler.jsonc> [refresh]  stdin: `wrangler d1 list --json` uuid matches env.staging DB database_id
 *   tsx guards.ts config <wrangler.jsonc> [free|paid] [refresh]
 *                                              env.staging matches the kit's fixed names and plan limits
 *   tsx guards.ts refresh-config <wrangler.jsonc> <refresh>
 *                                              stdin: `wrangler d1 list --json`; prints the config of that refresh
 *   tsx guards.ts prod-config <wrangler.jsonc> [free|paid]
 *                                              env.production has no placeholders and valid bindings, crons, and plan limits
 *   tsx guards.ts no-placeholder <wrangler.jsonc> <env>
 *                                              env.<env> holds no REPLACE-WITH-* placeholder
 *   tsx guards.ts url <staging-url> [--local]  URL is a staging origin (--local: loopback http only)
 *   tsx guards.ts origin <origin>              bare frontend origin (scheme://host[:port])
 *   tsx guards.ts cors-file <path> <origin>    R2 CORS rules[] file allows that origin's part PUT
 *   tsx guards.ts cors-policy <origin>         stdin: `wrangler r2 bucket cors list` allows the part PUT from exactly <origin>
 *   tsx guards.ts media-bucket <wrangler.jsonc> <bucket>  <bucket> is the env.staging MEDIA binding
 *   tsx guards.ts lifecycle <days>             stdin: `wrangler r2 bucket lifecycle list` aborts after <days>
 *   tsx guards.ts preflight <origin>           stdin: OPTIONS answer allows the part PUT from <origin>
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export type WorkersPlan = 'free' | 'paid';

export const STAGING_PREFIX = 'terrastories-staging-';
/** Workers Free: 5 cron triggers per account (all Workers, all environments). */
export const FREE_CRON_LIMIT_PER_ACCOUNT = 5;
/** Workers Paid: 1,000 cron triggers per account (all Workers, all environments). */
export const PAID_CRON_LIMIT_PER_ACCOUNT = 1000;
/** D1 Free: 500 MB per database. Keep 10 percent headroom. */
export const D1_FREE_MAX_BYTES = 500 * 1000 * 1000;
export const D1_HEADROOM_BYTES = Math.floor(D1_FREE_MAX_BYTES * 0.9);
/** D1 Paid: 10 GB per database. Keep 10 percent headroom. */
export const D1_PAID_MAX_BYTES = 10 * 1000 * 1000 * 1000;
export const D1_PAID_HEADROOM_BYTES = Math.floor(D1_PAID_MAX_BYTES * 0.9);
/** Workers Paid configurable CPU limit bounds (ms). */
export const PAID_CPU_MS_MIN = 1;
export const PAID_CPU_MS_MAX = 300_000;

/** Fixed staging resource names: the deployed config and the scripts share them. */
export const STAGING_NAMES = {
  worker: 'terrastories-staging-api',
  d1: 'terrastories-staging-db',
  media: 'terrastories-staging-media',
  erasure: 'terrastories-staging-erasure-records',
} as const;
export type StagingNames = Record<keyof typeof STAGING_NAMES, string>;

/**
 * Names for one refresh, YYYYMMDD: its own database and media bucket, so that
 * the copy in use is never touched. The Worker and the erasure records stay.
 */
export function stagingNames(refresh?: string): StagingNames {
  if (!refresh) return STAGING_NAMES;
  if (!/^20[0-9]{6}$/.test(refresh))
    throw new GuardError('refused: a refresh is named YYYYMMDD');
  return {
    ...STAGING_NAMES,
    d1: STAGING_NAMES.d1 + '-' + refresh,
    media: STAGING_NAMES.media + '-' + refresh,
  };
}
/** Exact cron strings src/worker.ts dispatches on (matched by string equality). */
export const WORKER_CRONS = ['0 * * * *', '* * * * *', '*/1 * * * *'] as const;

/** Placeholder origin in the committed CORS template (r2-cors.json); the kit
 * substitutes STAGING_FRONTEND_ORIGIN before wrangler reads the file. */
export const CORS_ORIGIN_PLACEHOLDER = '__STAGING_FRONTEND_ORIGIN__';
/** The one header a direct part upload must be allowed to send (SPEC-V2 §6.7). */
export const PART_UPLOAD_HEADER = 'x-amz-content-sha256';
/** SPEC-V2 §6.7: allowed method PUT and MaxAgeSeconds of at least 3600. */
export const CORS_MIN_MAX_AGE_SECONDS = 3600;
/** SPEC-V2 §6.7: abort incomplete multipart uploads after 1 day. */
export const ABORT_MULTIPART_DAYS = 1;

const NAME_RE = /^terrastories-staging-[a-z0-9][a-z0-9-]*$/;

export class GuardError extends Error {}

export function parseWorkersPlan(raw: string | undefined): WorkersPlan {
  const value = raw ?? 'free';
  if (value === 'free' || value === 'paid') return value;
  throw new GuardError(
    `refused: WORKERS_PLAN must be 'free' or 'paid' (got ${JSON.stringify(value)})`
  );
}

export function assertStagingName(name: string): void {
  if (!NAME_RE.test(name) || name.length > 63) {
    throw new GuardError(
      'refused: resource name must match ' +
        STAGING_PREFIX +
        '* (lowercase letters, digits, hyphens; max 63 chars)'
    );
  }
}

export function extractAccountIds(whoamiText: string): string[] {
  return [...whoamiText.matchAll(/\b[0-9a-f]{32}\b/gi)].map((m) =>
    (m[0] as string).toLowerCase()
  );
}

/**
 * The expected id must be a 32-hex account id AND appear in the whoami output.
 * With several accounts listed the match is still required, and the caller must
 * pin CLOUDFLARE_ACCOUNT_ID for wrangler so it targets that account.
 */
export function assertAccountMatches(
  whoamiText: string,
  expected: string | undefined
): void {
  const want = (expected ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(want)) {
    throw new GuardError(
      'refused: CLOUDFLARE_ACCOUNT_ID must be set to the expected 32-hex account id'
    );
  }
  if (!extractAccountIds(whoamiText).includes(want)) {
    throw new GuardError(
      'refused: wrangler whoami does not show the expected CLOUDFLARE_ACCOUNT_ID (wrong login or token)'
    );
  }
}

/** Strip // and /* *\/ comments and trailing commas, string-aware. */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += n ?? '';
        i += 1;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/'))
        i += 1;
      i += 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function countCrons(config: unknown, env: string): number {
  const root = (
    config && typeof config === 'object' ? config : {}
  ) as WranglerConfig;
  const envBlock = root.env?.[env];
  if (!envBlock || typeof envBlock !== 'object') return 0;
  return resolveEffectiveEnvConfig(config, env).triggers?.crons?.length ?? 0;
}

export type WranglerEnvBlock = {
  name?: string;
  account_id?: string;
  d1_databases?: Array<{
    binding?: string;
    database_name?: string;
    database_id?: string;
  }>;
  r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
  vars?: Record<string, string>;
  triggers?: { crons?: string[] };
  limits?: unknown;
};

export type WranglerConfig = WranglerEnvBlock & {
  env?: Record<string, WranglerEnvBlock | undefined>;
};

export type EffectiveEnvConfig = {
  name?: string;
  d1_databases?: WranglerEnvBlock['d1_databases'];
  r2_buckets?: WranglerEnvBlock['r2_buckets'];
  vars?: WranglerEnvBlock['vars'];
  triggers?: WranglerEnvBlock['triggers'];
  limits?: unknown;
};

/**
 * Compute the effective Wrangler config for `env.<envName>` per Wrangler's
 * per-key inheritance rules (nullish fallback `??`, matching Wrangler's
 * `inheritable()`):
 * - Inheritable: `limits` and `triggers` fall back to top-level when omitted
 *   or `null`; `name` derives `<root-name>-<envName>` when omitted or `null`.
 * - Non-inheritable: bindings (`d1_databases`, `r2_buckets`) and `vars` come
 *   strictly from the env block.
 */
export function resolveEffectiveEnvConfig(
  config: unknown,
  envName: string
): EffectiveEnvConfig {
  const root = (
    config && typeof config === 'object' ? config : {}
  ) as WranglerConfig;
  const envBlock = root.env?.[envName];
  if (!envBlock || typeof envBlock !== 'object') {
    throw new GuardError(`refused: wrangler.jsonc has no env.${envName}`);
  }
  const derivedName =
    typeof root.name === 'string' && root.name.length > 0
      ? `${root.name}-${envName}`
      : undefined;
  return {
    name: envBlock.name ?? derivedName,
    d1_databases: envBlock.d1_databases,
    r2_buckets: envBlock.r2_buckets,
    vars: envBlock.vars,
    triggers: envBlock.triggers ?? root.triggers ?? undefined,
    limits: envBlock.limits ?? root.limits ?? undefined,
  };
}

/**
 * Validate effective `limits` against the target Workers plan:
 * - Free: refuse any effective `limits` block (explicit or inherited).
 * - Paid: require `limits.cpu_ms` present, integer, 1..300000.
 */
export function assertPlanLimits(
  effectiveLimits: unknown,
  plan: WorkersPlan = 'free',
  envLabel = 'env.staging'
): void {
  const resolvedPlan = parseWorkersPlan(plan);
  if (resolvedPlan === 'free') {
    if (effectiveLimits !== undefined) {
      throw new GuardError(
        `refused: ${envLabel} has an effective limits block, which is forbidden on Workers Free`
      );
    }
    return;
  }
  if (
    !effectiveLimits ||
    typeof effectiveLimits !== 'object' ||
    Array.isArray(effectiveLimits)
  ) {
    throw new GuardError(
      `refused: ${envLabel} must set limits.cpu_ms (integer ${PAID_CPU_MS_MIN}..${PAID_CPU_MS_MAX}) on Workers Paid`
    );
  }
  const cpuMs = (effectiveLimits as Record<string, unknown>).cpu_ms;
  if (
    typeof cpuMs !== 'number' ||
    !Number.isInteger(cpuMs) ||
    cpuMs < PAID_CPU_MS_MIN ||
    cpuMs > PAID_CPU_MS_MAX
  ) {
    throw new GuardError(
      `refused: ${envLabel} limits.cpu_ms must be an integer between ${PAID_CPU_MS_MIN} and ${PAID_CPU_MS_MAX} on Workers Paid`
    );
  }
}

type StagingEnv = WranglerEnvBlock;

const PLACEHOLDER_RE = /REPLACE-WITH-/i;

function findPlaceholderValue(value: unknown, path: string): string | null {
  if (typeof value === 'string') {
    // The field, never the value: a config value may hold an address or a secret.
    return PLACEHOLDER_RE.test(value) ? path : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPlaceholderValue(value[i], `${path}[${String(i)}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const hit = findPlaceholderValue(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

/** account_id of a config: the top level and env.staging (undefined when absent). */
function accountIds(config: unknown): unknown[] {
  const root = (
    config && typeof config === 'object' ? config : {}
  ) as WranglerConfig;
  return [root.account_id, root.env?.staging?.account_id];
}

/**
 * Wrangler reads `account_id` from its config before CLOUDFLARE_ACCOUNT_ID, so
 * a config naming another account would send every resource and every write
 * there. An absent account_id is fine; a set one must be the expected id, at
 * the top level (it applies to every environment) and in env.staging (which
 * may repeat or override it). Never prints an id: the source and the field.
 */
export function assertConfigAccount(
  config: unknown,
  expected: string,
  source = 'the Wrangler config'
): void {
  const want = (expected ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(want)) {
    throw new GuardError(
      'refused: CLOUDFLARE_ACCOUNT_ID must be set to the expected 32-hex account id'
    );
  }
  const root = (
    config && typeof config === 'object' ? config : {}
  ) as WranglerConfig;
  const fields: Array<[string, unknown]> = [
    ['account_id', root.account_id],
    ['env.staging.account_id', root.env?.staging?.account_id],
  ];
  for (const [field, value] of fields) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.toLowerCase() !== want) {
      throw new GuardError(
        `refused: ${source} sets ${field} to another account than CLOUDFLARE_ACCOUNT_ID`
      );
    }
  }
}

/** The committed env.staging block must match the names the scripts create and the plan's limits rules. */
export function assertStagingConfig(
  config: unknown,
  plan: WorkersPlan = 'free',
  refresh?: string
): void {
  const names = stagingNames(refresh);
  const resolvedPlan = parseWorkersPlan(plan);
  const staging = resolveEffectiveEnvConfig(config, 'staging');
  const rawStaging = (config as WranglerConfig).env?.staging as StagingEnv;
  const bad = (what: string): never => {
    throw new GuardError('refused: env.staging ' + what);
  };
  if (rawStaging.name !== names.worker) bad('name is not ' + names.worker);
  const d1 = staging.d1_databases?.find((d) => d.binding === 'DB');
  if (d1?.database_name !== names.d1) bad('DB binding is not ' + names.d1);
  const bucket = (binding: string) =>
    staging.r2_buckets?.find((b) => b.binding === binding)?.bucket_name;
  if (bucket('MEDIA') !== names.media)
    bad('MEDIA binding is not ' + names.media);
  if (bucket('ERASURE_RECORDS') !== names.erasure)
    bad('ERASURE_RECORDS binding is not ' + names.erasure);
  if (staging.vars?.R2_BUCKET_NAME !== names.media)
    bad('R2_BUCKET_NAME var is not the media bucket');
  if (!staging.vars?.PUBLIC_ORIGIN) bad('has no PUBLIC_ORIGIN');
  const crons = [...(rawStaging.triggers?.crons ?? [])].sort();
  if (JSON.stringify(crons) !== JSON.stringify([...WORKER_CRONS].sort()))
    bad('crons must be exactly ' + WORKER_CRONS.join(' | '));
  assertPlanLimits(staging.limits, resolvedPlan, 'env.staging');
}

/**
 * Preflight for `env.production` before `wrangler deploy --env production`:
 * refuses any remaining `REPLACE-WITH-*` placeholder, staging resource names,
 * invalid DB UUID / PUBLIC_ORIGIN, missing bindings/crons, or invalid plan limits.
 */
export function assertProductionConfig(
  config: unknown,
  plan: WorkersPlan = 'free'
): void {
  const resolvedPlan = parseWorkersPlan(plan);
  const prod = resolveEffectiveEnvConfig(config, 'production');
  const rawProd = (config as WranglerConfig).env?.production;
  const bad = (what: string): never => {
    throw new GuardError('refused: env.production ' + what);
  };
  const placeholder = findPlaceholderValue(rawProd, 'env.production');
  if (placeholder) {
    bad('still contains unreplaced placeholder at ' + placeholder);
  }
  if (!prod.name || PLACEHOLDER_RE.test(prod.name)) {
    return bad('has no valid worker name');
  }
  if (prod.name.startsWith(STAGING_PREFIX)) {
    bad('name must not use the staging prefix ' + STAGING_PREFIX);
  }
  const dbs = (prod.d1_databases ?? []).filter((d) => d.binding === 'DB');
  const [db] = dbs;
  if (!db) bad('has no DB binding');
  if (dbs.length > 1) bad('has multiple DB bindings');
  if (!db.database_name || db.database_name.startsWith(STAGING_PREFIX)) {
    bad('DB database_name is missing or uses the staging prefix');
  }
  const dbId = typeof db.database_id === 'string' ? db.database_id : '';
  if (!UUID_RE.test(dbId) || dbId.toLowerCase() === ZERO_UUID) {
    bad('DB database_id is missing or not a valid D1 UUID');
  }
  const bucket = (binding: string) =>
    prod.r2_buckets?.find((b) => b.binding === binding)?.bucket_name;
  const media = bucket('MEDIA');
  const erasure = bucket('ERASURE_RECORDS');
  if (!media || media.startsWith(STAGING_PREFIX)) {
    bad('MEDIA binding is missing or uses the staging prefix');
  }
  if (!erasure || erasure.startsWith(STAGING_PREFIX)) {
    bad('ERASURE_RECORDS binding is missing or uses the staging prefix');
  }
  if (media === erasure) {
    bad('MEDIA and ERASURE_RECORDS must use distinct buckets');
  }
  if (prod.vars?.R2_BUCKET_NAME !== media) {
    bad('R2_BUCKET_NAME var is not the MEDIA bucket');
  }
  const publicOrigin = prod.vars?.PUBLIC_ORIGIN ?? '';
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(publicOrigin);
  } catch {
    return bad('PUBLIC_ORIGIN is not a valid https origin');
  }
  if (
    parsedOrigin.protocol !== 'https:' ||
    publicOrigin !== parsedOrigin.origin
  ) {
    bad('PUBLIC_ORIGIN must be a bare https origin');
  }
  const crons = [...(prod.triggers?.crons ?? [])].sort();
  if (JSON.stringify(crons) !== JSON.stringify([...WORKER_CRONS].sort())) {
    bad('crons must be exactly ' + WORKER_CRONS.join(' | '));
  }
  assertPlanLimits(prod.limits, resolvedPlan, 'env.production');
}

/**
 * Exact-name membership in `wrangler d1 list --json` / `r2 bucket list`
 * output. JSON: any string equal to the name under a name-like key. Text:
 * a `name: <value>` line or a whole line equal to the name. Never a
 * substring or prefix match.
 */
export function listHasName(output: string, name: string): boolean {
  const keys = new Set(['name', 'database_name', 'Name']);
  const walk = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some(walk);
    if (v && typeof v === 'object') {
      return Object.entries(v).some(([k, x]) =>
        typeof x === 'string' ? keys.has(k) && x === name : walk(x)
      );
    }
    return false;
  };
  try {
    return walk(JSON.parse(output));
  } catch {
    return output.split('\n').some((line) => {
      const t = line.trim();
      const m = /^name:\s*(\S+)$/i.exec(t);
      return (m ? m[1] : t) === name;
    });
  }
}

/**
 * Cron triggers are counted per account. `otherCrons` is the number already
 * used by other Workers (production template: 3).
 */
export function assertCronBudget(
  stagingCrons: number,
  otherCrons: number,
  plan: WorkersPlan = 'free'
): void {
  const resolvedPlan = parseWorkersPlan(plan);
  if (
    !Number.isFinite(stagingCrons) ||
    !Number.isFinite(otherCrons) ||
    stagingCrons < 0 ||
    otherCrons < 0
  ) {
    throw new GuardError('refused: invalid cron trigger count');
  }
  const limit =
    resolvedPlan === 'paid'
      ? PAID_CRON_LIMIT_PER_ACCOUNT
      : FREE_CRON_LIMIT_PER_ACCOUNT;
  if (stagingCrons + otherCrons > limit) {
    const planLabel = resolvedPlan === 'paid' ? 'Workers Paid' : 'Workers Free';
    throw new GuardError(
      'refused: ' +
        String(stagingCrons) +
        ' staging + ' +
        String(otherCrons) +
        ' other cron triggers exceed the ' +
        planLabel +
        ' limit of ' +
        String(limit) +
        ' per account'
    );
  }
}

export function assertD1Size(bytes: number, plan: WorkersPlan = 'free'): void {
  const resolvedPlan = parseWorkersPlan(plan);
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new GuardError('refused: unreadable D1 size');
  }
  const headroom =
    resolvedPlan === 'paid' ? D1_PAID_HEADROOM_BYTES : D1_HEADROOM_BYTES;
  if (bytes > headroom) {
    const limitLabel =
      resolvedPlan === 'paid' ? '10 GB paid limit' : '500 MB free limit';
    throw new GuardError(
      'refused: D1 database is ' +
        String(bytes) +
        ' bytes, above 90 percent of the ' +
        limitLabel
    );
  }
}

/**
 * Extract byte size from `wrangler d1 info <name> --json` output.
 * Wrangler renames `file_size` to `database_size` only when truthy, so a
 * 0-byte database may still report `file_size: 0`.
 */
export function extractD1SizeFromInfo(infoJson: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(infoJson);
  } catch {
    throw new GuardError(
      'refused: wrangler d1 info --json output is not valid JSON'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GuardError(
      'refused: wrangler d1 info --json output must be a JSON object'
    );
  }
  const record = parsed as Record<string, unknown>;
  const raw =
    record.database_size !== undefined
      ? record.database_size
      : record.file_size;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new GuardError(
      'refused: unreadable D1 size in wrangler d1 info --json'
    );
  }
  return raw;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * stdin: `wrangler d1 list --json` output from the guarded account.
 * Verifies that `env.staging` DB `database_id` in wrangler.jsonc equals the
 * UUID of `terrastories-staging-db` in that account, so a production UUID
 * pasted under the staging name cannot bind the staging Worker to production
 * data. Never prints UUIDs or account listings in error messages.
 */
export function assertStagingD1Id(
  config: unknown,
  d1ListJson: string,
  refresh?: string
): void {
  const names = stagingNames(refresh);
  const staging = (config as { env?: { staging?: StagingEnv } }).env?.staging;
  if (!staging) {
    throw new GuardError('refused: wrangler.jsonc has no env.staging');
  }
  const dbs = (staging.d1_databases ?? []).filter((d) => d.binding === 'DB');
  const [db] = dbs;
  if (!db) {
    throw new GuardError(
      'refused: wrangler.jsonc env.staging has no DB binding'
    );
  }
  if (dbs.length > 1) {
    throw new GuardError(
      'refused: wrangler.jsonc env.staging has multiple DB bindings'
    );
  }
  if (db.database_name !== names.d1) {
    throw new GuardError('refused: env.staging DB binding is not ' + names.d1);
  }
  const configuredId = typeof db.database_id === 'string' ? db.database_id : '';
  if (!UUID_RE.test(configuredId) || configuredId.toLowerCase() === ZERO_UUID) {
    throw new GuardError(
      'refused: wrangler.jsonc env.staging DB database_id is missing or not a valid D1 UUID'
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(d1ListJson);
  } catch {
    throw new GuardError(
      'refused: wrangler d1 list --json output is not valid JSON'
    );
  }
  if (!Array.isArray(parsed)) {
    throw new GuardError(
      'refused: wrangler d1 list --json output must be a JSON array'
    );
  }

  const matches = parsed.filter(
    (entry): entry is Record<string, unknown> =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).name === names.d1
  );
  const [match] = matches;
  if (!match) {
    throw new GuardError(
      'refused: ' +
        names.d1 +
        ' was not found in wrangler d1 list --json for this account'
    );
  }
  if (matches.length > 1) {
    throw new GuardError(
      'refused: multiple ' + names.d1 + ' entries in wrangler d1 list --json'
    );
  }

  const accountUuid = match.uuid;
  if (
    typeof accountUuid !== 'string' ||
    !UUID_RE.test(accountUuid) ||
    accountUuid.toLowerCase() === ZERO_UUID
  ) {
    throw new GuardError(
      'refused: ' +
        names.d1 +
        ' entry in wrangler d1 list --json has no valid uuid'
    );
  }

  if (configuredId.toLowerCase() !== accountUuid.toLowerCase()) {
    throw new GuardError(
      'refused: wrangler.jsonc env.staging DB database_id does not match ' +
        names.d1 +
        ' in this account'
    );
  }
}

/**
 * `env.<env>` must hold no `REPLACE-WITH-*` placeholder. The config of a
 * refresh is env.staging of the base config with another database and bucket,
 * so provision.sh checks the base before it creates either.
 */
export function assertNoPlaceholders(config: unknown, env: string): void {
  const block = (config as WranglerConfig).env?.[env];
  const placeholder = findPlaceholderValue(block, `env.${env}`);
  if (placeholder)
    throw new GuardError('refused: unreplaced placeholder at ' + placeholder);
}

/**
 * The Wrangler config of one refresh: the staging environment of the base
 * config with the database and the bucket of that refresh, and nothing else
 * changed. Deploying it switches the Worker to that copy, both at once.
 */
export function refreshConfig(
  base: unknown,
  refresh: string,
  d1ListJson: string
): unknown {
  assertStagingConfig(base);
  const names = stagingNames(refresh);
  const { env, ...top } = structuredClone(base) as WranglerConfig;
  const staging = env!.staging!;
  const db = staging.d1_databases!.find((d) => d.binding === 'DB')!;
  let list: unknown;
  try {
    list = JSON.parse(d1ListJson);
  } catch {
    throw new GuardError(
      'refused: wrangler d1 list --json output is not valid JSON'
    );
  }
  const found = (Array.isArray(list) ? list : []).find(
    (d: { name?: unknown } | null) => d?.name === names.d1
  ) as { uuid?: string } | undefined;
  db.database_name = names.d1;
  db.database_id = found?.uuid ?? '';
  staging.r2_buckets!.find((b) => b.binding === 'MEDIA')!.bucket_name =
    names.media;
  staging.vars!.R2_BUCKET_NAME = names.media;
  const config = { ...top, env: { staging } };
  // The refresh config is the base's, so it must name the same account (or
  // none): a generated config never points at another one.
  if (JSON.stringify(accountIds(config)) !== JSON.stringify(accountIds(base)))
    throw new GuardError(
      'refused: the config of a refresh must keep the account of the base'
    );
  assertNoPlaceholders(config, 'staging');
  assertStagingConfig(config, 'free', refresh);
  assertStagingD1Id(config, d1ListJson, refresh);
  return config;
}

export function assertStagingUrl(
  raw: string,
  allowHost?: string,
  local = false
): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GuardError('refused: STAGING_URL is not a URL');
  }
  if (local) {
    // Explicit rehearsal against a workerd (wrangler dev --local) on this
    // machine: plain http, loopback host only, never a staging or production
    // name, so the flag cannot point the kit at a remote plain-http target.
    const loopback = ['127.0.0.1', 'localhost', '[::1]'];
    if (url.protocol !== 'http:' || !loopback.includes(url.hostname)) {
      throw new GuardError(
        'refused: --local accepts only http://127.0.0.1, http://localhost or http://[::1]'
      );
    }
    return;
  }
  if (url.protocol !== 'https:') {
    throw new GuardError('refused: STAGING_URL must be https');
  }
  const host = url.hostname.toLowerCase();
  const isProd =
    host === 'our.terrastories.app' || host.endsWith('herokuapp.com');
  const stagingHost =
    host.startsWith(STAGING_PREFIX) || host.includes('-staging-');
  if (isProd || !(stagingHost || (allowHost && allowHost === host))) {
    throw new GuardError(
      'refused: STAGING_URL host is not a staging host (' +
        STAGING_PREFIX +
        '*.workers.dev); set STAGING_ALLOW_HOST to the exact host to override'
    );
  }
}

// Which copy the Worker serves (served-copy.ts). These three read what wrangler
// wrote or answered, and refuse every shape that they do not know.

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** One JSON object from `text`, or a refusal that names where it came from. */
function jsonObject(text: string, source: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Said below.
  }
  if (!isRecord(value))
    throw new GuardError(`refused: ${source} is not in the expected form`);
  return value;
}

/**
 * The https origins that the last deploy entry names among its targets, in the
 * ND-JSON file that wrangler writes to WRANGLER_OUTPUT_FILE_PATH. A route, a
 * custom domain or a schedule is not an origin and is left out.
 */
export function lastDeployOrigins(ndjson: string): string[] {
  const source = 'the record of the deploy';
  const deploy = ndjson
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return jsonObject(line, source);
      } catch {
        // Wrangler appends, so another deploy would not remove the line.
        throw new GuardError(
          `refused: ${source} holds a broken line: move the record away and deploy this copy again`
        );
      }
    })
    .filter((entry) => entry.type === 'deploy')
    .pop();
  const targets = deploy?.targets;
  const origins = (
    Array.isArray(targets) && targets.every((t) => typeof t === 'string')
      ? (targets as string[])
      : []
  ).filter((t) => {
    try {
      const url = new URL(t);
      return url.protocol === 'https:' && url.origin === t.replace(/\/$/, '');
    } catch {
      return false;
    }
  });
  if (origins.length === 0)
    throw new GuardError(
      `refused: ${source} names no https address: deploy this copy again`
    );
  return origins.map((t) => new URL(t).origin);
}

/** The version with all the traffic, from `wrangler deployments status --json`. */
export function activeVersionId(statusJson: string): string {
  const source = 'the answer of wrangler deployments status';
  const { versions } = jsonObject(statusJson, source);
  const only =
    Array.isArray(versions) && versions.length === 1 ? versions[0] : null;
  if (
    !isRecord(only) ||
    only.percentage !== 100 ||
    typeof only.version_id !== 'string' ||
    !UUID_RE.test(only.version_id)
  )
    throw new GuardError(
      'refused: the active deployment is not one version with 100 % of the traffic'
    );
  return only.version_id;
}

/**
 * The version of `wrangler versions view <id> --json` must bind DB to the
 * database and MEDIA to the bucket of the copy.
 */
export function assertVersionBindsCopy(
  viewJson: string,
  copy: { d1: string; bucket: string; day?: string }
): void {
  const source = 'the answer of wrangler versions view';
  const { resources } = jsonObject(viewJson, source);
  const bindings = isRecord(resources) ? resources.bindings : undefined;
  if (!Array.isArray(bindings))
    throw new GuardError(`refused: ${source} is not in the expected form`);
  const only = (name: string, type: string) => {
    const found = bindings.filter(
      (b): b is Record<string, unknown> => isRecord(b) && b.name === name
    );
    return found.length === 1 && found[0]!.type === type ? found[0]! : {};
  };
  const db = only('DB', 'd1');
  // The id is named `id` or `database_id`: each one that is there must match.
  const ids = [db.id, db.database_id].filter((id) => id !== undefined);
  const want = copy.d1.toLowerCase();
  if (
    ids.length === 0 ||
    !ids.every((id) => typeof id === 'string' && id.toLowerCase() === want) ||
    only('MEDIA', 'r2_bucket').bucket_name !== copy.bucket
  )
    throw new GuardError(
      'refused: the Worker does not serve the copy' +
        (copy.day ? ` of refresh ${copy.day}` : '')
    );
}

// Wrangler colours its tables on a TTY: strip ANSI so a captured answer and
// an interactive one parse the same way.
const ANSI_RE = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');
const LABEL_RE = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/;

/**
 * Labelled blocks from `wrangler r2 bucket cors list` and `lifecycle list`:
 * one block per rule, blocks separated by blank lines, `label: value` lines
 * whose values are column-aligned, and a wrapped value continued on the next
 * (indented) line. The same parser reads an HTTP header block, which is why
 * the label charset includes `-`.
 */
export function parseLabelledBlocks(text: string): Record<string, string>[] {
  const blocks: Record<string, string>[] = [];
  for (const block of text
    .replace(ANSI_RE, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n+/)) {
    const view: Record<string, string> = {};
    let key = '';
    for (const line of block.split('\n')) {
      const field = LABEL_RE.exec(line);
      if (field) {
        key = field[1] as string;
        view[key] = (field[2] as string).trim();
      } else if (key && line.trim()) {
        view[key] = (view[key] ?? '') + ' ' + line.trim();
      }
    }
    if (key) blocks.push(view);
  }
  return blocks;
}

/** Comma-separated CORS list value as lowercase tokens (`PUT, GET` -> ...). */
function tokens(value: string | string[] | undefined): string[] {
  const list = Array.isArray(value) ? value : (value ?? '').split(',');
  return list.map((token) => token.trim().toLowerCase()).filter(Boolean);
}

/** STAGING_FRONTEND_ORIGIN: a bare http(s) origin, no path, query or fragment. */
export function assertFrontendOrigin(raw: string): void {
  // Not trimmed: a padded value would be substituted verbatim into the CORS file.
  const value = raw ?? '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new GuardError(
      'refused: STAGING_FRONTEND_ORIGIN is not a URL (expected an origin such as https://app.example.org)'
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new GuardError(
      'refused: STAGING_FRONTEND_ORIGIN must be an http(s) origin'
    );
  }
  if (value !== url.origin) {
    throw new GuardError(
      'refused: STAGING_FRONTEND_ORIGIN must be exactly scheme://host[:port] (no trailing slash, path, query or fragment, lowercase host, no default port)'
    );
  }
  if ((url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) {
    throw new GuardError(
      'refused: STAGING_FRONTEND_ORIGIN must be a bare origin (scheme://host[:port]), without a path, query or fragment'
    );
  }
}

type CorsRule = {
  allowed?: { origins?: string[]; methods?: string[]; headers?: string[] };
  exposeHeaders?: string[];
  maxAgeSeconds?: number;
};

/**
 * The rendered CORS file wrangler gets: R2's `rules` (not AWS `CORSRules`),
 * one rule that allows the part upload, and — when the origin is passed —
 * exactly the operator's frontend origin, so a template that was never
 * rendered is refused before it reaches the bucket.
 */
export function assertCorsFile(path: string, origin?: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new GuardError('refused: CORS config ' + path + ' is not valid JSON');
  }
  const rules = (parsed as { rules?: unknown }).rules;
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new GuardError(
      'refused: CORS config ' +
        path +
        ' must hold a non-empty rules array (the R2 format, not AWS CORSRules)'
    );
  }
  const match = (rules as CorsRule[]).find(
    (rule) =>
      tokens(rule.allowed?.methods).includes('put') &&
      tokens(rule.allowed?.headers).includes(PART_UPLOAD_HEADER)
  );
  if (!match) {
    throw new GuardError(
      'refused: CORS config ' +
        path +
        ' has no rule allowing PUT with ' +
        PART_UPLOAD_HEADER
    );
  }
  if (!tokens(match.exposeHeaders).includes('etag')) {
    throw new GuardError('refused: CORS config ' + path + ' must expose ETag');
  }
  if ((match.maxAgeSeconds ?? 0) < CORS_MIN_MAX_AGE_SECONDS) {
    throw new GuardError(
      'refused: CORS config ' +
        path +
        ' must set maxAgeSeconds to at least ' +
        String(CORS_MIN_MAX_AGE_SECONDS)
    );
  }
  const origins = tokens(match.allowed?.origins);
  if (origin !== undefined && !origins.includes(origin.toLowerCase())) {
    throw new GuardError(
      'refused: CORS config ' +
        path +
        ' does not allow the origin ' +
        origin +
        ' (was STAGING_FRONTEND_ORIGIN substituted?)'
    );
  }
}

/**
 * stdin: `wrangler r2 bucket cors list` must show one rule that allows
 * exactly the configured origin (no other, no wildcard), PUT, the part header,
 * exposes ETag and caches the preflight for at least CORS_MIN_MAX_AGE_SECONDS.
 */
export function assertCorsPolicyAllowsUploads(
  listText: string,
  origin: string
): void {
  const want = origin.trim().toLowerCase();
  const rules = parseLabelledBlocks(listText);
  // Every rule that lets a browser PUT must be for exactly this origin: a
  // second rule with a wildcard or another origin would widen the policy.
  const widened = rules.some(
    (rule) =>
      tokens(rule.allowed_methods).includes('put') &&
      tokens(rule.allowed_origins).some((o) => o !== want)
  );
  if (widened) {
    throw new GuardError(
      'refused: the R2 CORS policy lets another origin (or *) PUT; only ' +
        origin +
        ' may'
    );
  }
  const allowed = rules.some((rule) => {
    const origins = tokens(rule.allowed_origins);
    return (
      origins.length === 1 &&
      origins[0] === want &&
      tokens(rule.allowed_methods).includes('put') &&
      tokens(rule.allowed_headers).includes(PART_UPLOAD_HEADER) &&
      tokens(rule.exposed_headers).includes('etag') &&
      Number(rule.max_age_seconds) >= CORS_MIN_MAX_AGE_SECONDS
    );
  });
  if (!allowed) {
    throw new GuardError(
      'refused: the R2 CORS policy has no rule for exactly the origin ' +
        origin +
        ' allowing PUT with ' +
        PART_UPLOAD_HEADER +
        ', exposing ETag, with max age >= ' +
        String(CORS_MIN_MAX_AGE_SECONDS) +
        ' (wrangler r2 bucket cors list)'
    );
  }
}

/** stdin: `wrangler r2 bucket lifecycle list` must show an enabled rule that
 * aborts incomplete multipart uploads after exactly <days> days. */
export function assertLifecycleAbortRule(listText: string, days: number): void {
  if (!Number.isInteger(days) || days < 1) {
    throw new GuardError('refused: lifecycle days must be a positive integer');
  }
  // One phrase, so "after N days" must belong to the abort action itself. The
  // rule must cover the whole bucket: a prefix-scoped rule leaves the rest of
  // the bucket's incomplete uploads in place.
  const phrase = new RegExp(
    'abort incomplete multipart uploads after ' + String(days) + ' days?\\b',
    'i'
  );
  const wholeBucket = (prefix: string | undefined): boolean => {
    if (prefix === undefined) return false;
    const value = prefix.trim().toLowerCase();
    return (
      value === '' || value === '(all prefixes)' || value === 'all prefixes'
    );
  };
  const found = parseLabelledBlocks(listText).some((rule) => {
    // A rule without an explicit "enabled: Yes" never counts (fail closed).
    const enabled = (rule.enabled ?? 'no').trim().toLowerCase();
    return (
      enabled === 'yes' &&
      wholeBucket(rule.prefix) &&
      phrase.test(rule.action ?? '')
    );
  });
  if (!found) {
    throw new GuardError(
      'refused: no enabled lifecycle rule aborting incomplete multipart uploads after ' +
        String(days) +
        ' day(s) (wrangler r2 bucket lifecycle list)'
    );
  }
}

/** The probe/preflight bucket must be the one the deployed Worker's MEDIA binding uses. */
export function assertMediaBucket(config: unknown, bucket: string): void {
  const staging = (
    config as {
      env?: {
        staging?: {
          r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
        };
      };
    }
  ).env?.staging;
  const bound = staging?.r2_buckets?.find(
    (b) => b.binding === 'MEDIA'
  )?.bucket_name;
  if (!bound) {
    throw new GuardError(
      'refused: wrangler.jsonc env.staging has no MEDIA bucket binding'
    );
  }
  if (bound !== bucket) {
    throw new GuardError(
      'refused: R2_BUCKET_NAME ' +
        bucket +
        ' is not the deployed Worker MEDIA bucket ' +
        bound
    );
  }
}

/** stdin: the OPTIONS answer a browser sends before a direct part PUT. */
export function assertCorsPreflight(origin: string, response: string): void {
  // Header block only (up to the first blank line), and only a 2xx answer: a
  // body that merely looks like headers must not pass.
  const head = response.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)[0] ?? '';
  // Browsers reject a repeated Access-Control-Allow-Origin, and the block
  // parser would keep only the last one: require exactly one.
  const allowOriginCount = (
    head.match(/^access-control-allow-origin[ \t]*:/gim) ?? []
  ).length;
  const statusOk =
    /^HTTP\/\S+\s+2\d\d\b/.test(head.trimStart()) && allowOriginCount === 1;
  const allowed =
    statusOk &&
    parseLabelledBlocks(head).some((block) => {
      const header: Record<string, string> = {};
      for (const [name, value] of Object.entries(block))
        header[name.toLowerCase()] = value;
      const allowOrigin = (header['access-control-allow-origin'] ?? '').trim();
      // A single exact value (browsers compare case-sensitively): a
      // comma-separated list or a differently cased origin is not valid.
      const originsOk = allowOrigin === '*' || allowOrigin === origin;
      const methods = tokens(header['access-control-allow-methods']);
      const headers = tokens(header['access-control-allow-headers']);
      return (
        originsOk &&
        (methods.includes('put') || methods.includes('*')) &&
        (headers.includes('*') || headers.includes(PART_UPLOAD_HEADER))
      );
    });
  if (!allowed) {
    throw new GuardError(
      'refused: the R2 preflight answer does not allow PUT with ' +
        PART_UPLOAD_HEADER +
        ' from ' +
        origin +
        ' (Access-Control-Allow-Origin/Methods/Headers)'
    );
  }
}

function readStdin(): string {
  return readFileSync(0, 'utf8');
}

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'name' && rest.length > 0) rest.forEach(assertStagingName);
    else if (cmd === 'has-name' && rest.length === 1)
      return listHasName(readStdin(), rest[0] as string) ? 0 : 3;
    else if (cmd === 'config' && rest.length >= 1 && rest.length <= 3)
      assertStagingConfig(
        parseJsonc(readFileSync(rest[0] as string, 'utf8')),
        parseWorkersPlan(rest[1]),
        rest[2]
      );
    else if (cmd === 'refresh-config' && rest.length === 2)
      process.stdout.write(
        JSON.stringify(
          refreshConfig(
            parseJsonc(readFileSync(rest[0] as string, 'utf8')),
            rest[1] as string,
            readStdin()
          ),
          null,
          2
        ) + '\n'
      );
    else if (cmd === 'prod-config' && (rest.length === 1 || rest.length === 2))
      assertProductionConfig(
        parseJsonc(readFileSync(rest[0] as string, 'utf8')),
        parseWorkersPlan(rest[1])
      );
    else if (cmd === 'no-placeholder' && rest.length === 2)
      assertNoPlaceholders(
        parseJsonc(readFileSync(rest[0] as string, 'utf8')),
        rest[1] as string
      );
    else if (cmd === 'account' && rest.length === 1)
      assertAccountMatches(readStdin(), rest[0]);
    else if (cmd === 'account-config' && rest.length >= 2) {
      const expected = rest[0] as string;
      for (const path of rest.slice(1))
        assertConfigAccount(
          parseJsonc(readFileSync(path, 'utf8')),
          expected,
          path
        );
    } else if (cmd === 'crons' && rest.length >= 2 && rest.length <= 4) {
      const config = parseJsonc(readFileSync(rest[0] as string, 'utf8'));
      const otherRaw = rest[2] ?? '0';
      const otherCrons = otherRaw === '' ? Number.NaN : Number(otherRaw);
      assertCronBudget(
        countCrons(config, rest[1] as string),
        otherCrons,
        parseWorkersPlan(rest[3])
      );
    } else if (
      cmd === 'd1-size' &&
      rest[0] === '--json' &&
      (rest.length === 1 || rest.length === 2)
    )
      assertD1Size(
        extractD1SizeFromInfo(readStdin()),
        parseWorkersPlan(rest[1])
      );
    else if (cmd === 'd1-size' && (rest.length === 1 || rest.length === 2))
      assertD1Size(
        rest[0] === '' ? Number.NaN : Number(rest[0]),
        parseWorkersPlan(rest[1])
      );
    else if (cmd === 'd1-id' && (rest.length === 1 || rest.length === 2))
      assertStagingD1Id(
        parseJsonc(readFileSync(rest[0] as string, 'utf8')),
        readStdin(),
        rest[1]
      );
    else if (cmd === 'url' && rest.length === 1)
      assertStagingUrl(rest[0] as string, process.env.STAGING_ALLOW_HOST);
    else if (cmd === 'url' && rest.length === 2 && rest[1] === '--local')
      assertStagingUrl(rest[0] as string, undefined, true);
    else if (cmd === 'origin' && rest.length === 1)
      assertFrontendOrigin(rest[0] as string);
    else if (cmd === 'cors-file' && rest.length === 2)
      assertCorsFile(rest[0] as string, rest[1]);
    else if (cmd === 'cors-policy' && rest.length === 1)
      assertCorsPolicyAllowsUploads(readStdin(), rest[0] as string);
    else if (cmd === 'media-bucket' && rest.length === 2)
      assertMediaBucket(
        parseJsonc(readFileSync(rest[0] as string, 'utf8')),
        rest[1] as string
      );
    else if (cmd === 'lifecycle' && rest.length === 1)
      assertLifecycleAbortRule(readStdin(), Number(rest[0]));
    else if (cmd === 'preflight' && rest.length === 1)
      assertCorsPreflight(rest[0] as string, readStdin());
    else {
      process.stderr.write(
        'usage: guards.ts name|has-name|account|account-config|crons|d1-size|d1-id|config|refresh-config|prod-config|no-placeholder|url|' +
          'origin|cors-file|cors-policy|media-bucket|lifecycle|preflight ...\n'
      );
      return 2;
    }
  } catch (error) {
    if (error instanceof GuardError) {
      process.stderr.write(error.message + '\n');
      return 1;
    }
    throw error;
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2));
}
