/**
 * Gives the system administrator of `super-admin.sql` a password
 * (docs/SUPER-ADMIN-SETUP.md, "Cloudflare D1"). That account starts with one
 * login code and no password, and the walkthrough of the staging kit signs in
 * with a password (scripts/shadow/REFRESH-CLOUDFLARE.md, step 7).
 *
 *   STAGING_URL=https://terrastories-staging-api.<sub>.workers.dev \
 *   WT_SUPER_PASSWORD=... WT_SUPER_CODE=... \
 *     npx tsx scripts/staging/redeem-super-admin.ts --refresh YYYYMMDD
 *
 * The secrets come from the environment only, so neither is in the shell
 * history or in the process list. The one argument is the refresh day, which is
 * no secret; STAGING_REFRESH_DAY can name it too. STAGING_URL must pass the
 * staging guard, and with a day served-copy.ts must prove that our deployed
 * Worker at that address serves that copy (needs CLOUDFLARE_ACCOUNT_ID).
 * Without a day it sends only to a rehearsal on this machine (loopback http).
 * A redirect is never followed. The code goes once to
 * POST /v2/auth/recovery/redeem, with a verifier stretched from the password
 * as the browser does it; the session that starts is ended at once with
 * POST /v2/auth/logout. The output is one line: what was done, or what was
 * refused, or the route and the status that failed. The code, the password,
 * the verifier, the cookie and the text of the server are never printed. Exit 0
 * when the password is set, 1 for anything else. The code works once and
 * expires 72 hours after it was made.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertStagingUrl } from './guards.js';
import {
  REPO_ROOT,
  assertServesCopy,
  wranglerIn,
  type Wrangler,
} from './served-copy.js';
import { newVerifier } from '../walkthrough/kdf.js';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const REDEEM = '/v2/auth/recovery/redeem';
const LOGOUT = '/v2/auth/logout';

/**
 * One call: it follows no redirect and waits 30 seconds. When nothing comes
 * back, the error says so by route: the text of a network error can hold
 * anything.
 */
async function call(
  fetchImpl: FetchLike,
  baseUrl: string,
  route: string,
  init: RequestInit
): Promise<Response> {
  try {
    return await fetchImpl(baseUrl + route, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error(
      `POST ${route}: no answer (a redirect, a network error or a timeout)`
    );
  }
}

/**
 * Redeem the one-time code of the system administrator, which sets the
 * password, and end the session that it opens. A code alone names an account
 * that belongs to no community, so no identifier and no community are sent.
 * A failure throws an error whose message names the route and the status,
 * never a value.
 */
export async function setSuperAdminPassword(
  fetchImpl: FetchLike,
  baseUrl: string,
  password: string,
  code: string
): Promise<void> {
  const body = JSON.stringify({
    code,
    password: await newVerifier(password),
  });
  // The server may have taken the request before the answer was lost or failed.
  const maybeSet =
    'the password may be set; try to sign in before you make a new code';
  const res = await call(fetchImpl, baseUrl, REDEEM, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  }).catch((error: Error) => {
    throw new Error(`${error.message}; ${maybeSet}`);
  });
  if (res.status !== 200)
    throw new Error(
      `POST ${REDEEM} answered ${res.status}` +
        (res.status >= 500 ? `; ${maybeSet}` : '')
    );
  // From here on the password is set, and a failure must say so.
  try {
    const cookie = res.headers
      .getSetCookie?.()
      .map((line) => line.split(';')[0])
      .find((pair) => pair?.startsWith('ts_session='));
    if (!cookie) throw new Error(`POST ${REDEEM} set no ts_session cookie`);
    const out = await call(fetchImpl, baseUrl, LOGOUT, {
      method: 'POST',
      headers: { cookie },
    });
    if (out.status !== 204)
      throw new Error(`POST ${LOGOUT} answered ${out.status} (expected 204)`);
  } catch (error) {
    throw new Error(
      `the password is set, but the session of the code was not ended: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike = fetch,
  deps: { root: string; wrangler: Wrangler } = {
    root: REPO_ROOT,
    wrangler: wranglerIn(REPO_ROOT, env),
  }
): Promise<number> {
  let baseUrl = env.STAGING_URL?.trim().replace(/\/+$/, '');
  const password = env.WT_SUPER_PASSWORD;
  const code = env.WT_SUPER_CODE;
  try {
    if (argv.length > 0 && (argv.length !== 2 || argv[0] !== '--refresh'))
      throw new Error(
        'usage: redeem-super-admin.ts [--refresh YYYYMMDD]; STAGING_URL, WT_SUPER_PASSWORD and WT_SUPER_CODE come from the environment'
      );
    if (!baseUrl || !password || !code)
      throw new Error(
        'STAGING_URL, WT_SUPER_PASSWORD and WT_SUPER_CODE are required (environment only)'
      );
    // Before anything is sent.
    const day = argv[1] ?? env.STAGING_REFRESH_DAY;
    if (day) {
      assertStagingUrl(baseUrl, env.STAGING_ALLOW_HOST);
      baseUrl = assertServesCopy({ ...deps, day, url: baseUrl, env });
    } else {
      try {
        assertStagingUrl(baseUrl, undefined, true);
      } catch {
        throw new Error(
          'refused: without --refresh YYYYMMDD (or STAGING_REFRESH_DAY) this script sends only to a rehearsal on this machine'
        );
      }
    }
    await setSuperAdminPassword(fetchImpl, baseUrl, password, code);
  } catch (error) {
    // Every error from here names a route and a status, a variable or a
    // refusal: never a value. A network error was replaced in call().
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    return 1;
  }
  process.stdout.write(
    '-- password set for the super admin; the session of the code is ended\n'
  );
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
