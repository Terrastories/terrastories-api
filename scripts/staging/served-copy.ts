/**
 * Proof that the Worker at STAGING_URL serves the copy of one refresh day
 * (scripts/shadow/REFRESH-CLOUDFLARE.md), before a secret is sent to it.
 * All copies are one Worker, and only the last deploy says which one it serves.
 *
 *   STAGING_URL=... CLOUDFLARE_ACCOUNT_ID=... \
 *     npx tsx scripts/staging/served-copy.ts --refresh YYYYMMDD
 *
 * 1. STAGING_URL must be an address that the last deploy of that day named, in
 *    wrangler.refresh-DAY.deploy.ndjson (written by provision.sh --deploy).
 * 2. The active deployment, asked from Cloudflare, must be one version.
 * 3. That version must bind the database and the bucket of
 *    wrangler.refresh-DAY.jsonc.
 * It only reads. Exit 0 when all three hold, 1 for anything else.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  GuardError,
  activeVersionId,
  assertAccountMatches,
  assertConfigAccount,
  assertVersionBindsCopy,
  lastDeployOrigins,
  parseJsonc,
  stagingNames,
  type WranglerConfig,
} from './guards.js';

/** Runs `wrangler <args>` and gives what it printed on stdout. */
export type Wrangler = (args: string[]) => string;

export const REPO_ROOT = resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '../..'
);

export const wranglerIn =
  (root: string, env: NodeJS.ProcessEnv): Wrangler =>
  (args) => {
    // Wrangler needs none of the walkthrough's variables, and some are secrets.
    const childEnv = Object.fromEntries(
      Object.entries(env).filter(([name]) => !name.startsWith('WT_'))
    );
    try {
      return execFileSync('npx', ['wrangler', ...args], {
        cwd: root,
        env: childEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 120_000,
      });
    } catch {
      throw new GuardError(`refused: wrangler ${args[0]} failed`);
    }
  };

/** The database and the bucket that the config of `day` binds, and the config. */
function copyOfDay(path: string, day: string) {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new GuardError(`refused: wrangler.refresh-${day}.jsonc is missing`);
  }
  const names = stagingNames(day);
  try {
    const config = parseJsonc(text) as WranglerConfig;
    const staging = config.env!.staging!;
    const db = staging.d1_databases!.find((d) => d.binding === 'DB')!;
    const media = staging.r2_buckets!.find((b) => b.binding === 'MEDIA')!;
    if (
      db.database_name === names.d1 &&
      db.database_id &&
      media.bucket_name === names.media
    )
      return {
        copy: { d1: db.database_id, bucket: names.media, day },
        config,
      };
  } catch {
    // Said below, without the text of the file.
  }
  throw new GuardError(
    `refused: wrangler.refresh-${day}.jsonc does not bind the database and the bucket of that day`
  );
}

/**
 * Returns the origin to send to. It throws a GuardError, one sentence, when
 * that origin is not proven to serve the copy of `day`.
 */
export function assertServesCopy(input: {
  root: string;
  day: string;
  url: string;
  env: NodeJS.ProcessEnv;
  wrangler: Wrangler;
}): string {
  const { root, day, env, wrangler } = input;
  if (!/^20\d{6}$/.test(day))
    throw new GuardError('refused: a refresh is named YYYYMMDD');
  const configPath = join(root, `wrangler.refresh-${day}.jsonc`);
  const { copy, config } = copyOfDay(configPath, day);
  // Before the first wrangler call: its config must name no other account.
  assertConfigAccount(config, env.CLOUDFLARE_ACCOUNT_ID ?? '', configPath);
  let record: string;
  try {
    record = readFileSync(
      join(root, `wrangler.refresh-${day}.deploy.ndjson`),
      'utf8'
    );
  } catch {
    throw new GuardError(
      `refused: there is no record of a deploy of refresh ${day}: run provision.sh --refresh ${day} --deploy --apply`
    );
  }
  const origins = lastDeployOrigins(record);
  let url: URL | null = null;
  try {
    url = new URL(input.url);
  } catch {
    // Said below.
  }
  // Nothing but the origin: no user, path, query or fragment.
  if (!url || url.href !== url.origin + '/' || !origins.includes(url.origin))
    throw new GuardError(
      `refused: STAGING_URL is not the address that the deploy of refresh ${day} named`
    );
  assertAccountMatches(
    wrangler(['whoami', '--env', 'staging', '--config', configPath]),
    env.CLOUDFLARE_ACCOUNT_ID
  );
  const target = ['--env', 'staging', '--config', configPath, '--json'];
  const version = activeVersionId(
    wrangler(['deployments', 'status', ...target])
  );
  assertVersionBindsCopy(
    wrangler(['versions', 'view', version, ...target]),
    copy
  );
  return url.origin;
}

export function main(argv: string[], env: NodeJS.ProcessEnv): number {
  try {
    if (argv.length !== 2 || argv[0] !== '--refresh')
      throw new GuardError('usage: served-copy.ts --refresh YYYYMMDD');
    assertServesCopy({
      root: REPO_ROOT,
      day: argv[1]!,
      url: env.STAGING_URL?.trim() ?? '',
      env,
      wrangler: wranglerIn(REPO_ROOT, env),
    });
  } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    process.stderr.write(error.message + '\n');
    return 1;
  }
  process.stdout.write(`-- the Worker serves the copy of refresh ${argv[1]}\n`);
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
