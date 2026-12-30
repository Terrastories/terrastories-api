/**
 * Signs in on V1 and V2 with the fixture accounts and reads one signed-in page
 * or route with each. Run by "sandbox.sh check", inside the V2 container:
 *
 *   tsx scripts/shadow/sandbox/sign-in.ts V1_URL V2_URL
 *
 * Output holds user ids, paths and statuses. Never print a password, a cookie
 * or the text of an answer.
 */
import type { Actor, Reply } from '../../walkthrough/client.js';
import {
  accounts,
  CheckError,
  newActor,
  nullEmail,
  requireStatus,
  signInV1 as openV1,
  signInV2 as openV2,
  type Account,
} from './accounts.js';

const v1Page = (account: Account) =>
  account.role === 'super_admin' ? '/en/admin' : '/en/member/stories';
const v2Route = (account: Account) =>
  account.role === 'super_admin' ? '/v2/admin/communities' : '/v2/stories';

const [v1, v2] = process.argv.slice(2);
if (!v1 || !v2) {
  console.error('usage: sign-in.ts V1_URL V2_URL');
  process.exit(2);
}

/** Every stylesheet, script and image that the page takes from the build. */
async function checkAssets(actor: Actor, page: Reply, path: string) {
  const found = page.text.matchAll(
    /(?:src|href)="([^"]*\/(?:assets|packs)\/[^"]+)"/g
  );
  const assets = new Set(
    [...found].map(([, url]) => new URL(url!, v1).pathname)
  );
  if (assets.size === 0) throw new CheckError(`${path} names no built asset`);
  for (const asset of assets)
    requireStatus(await actor.call('GET', asset), 200, asset);
}

async function signInV1(account: Account): Promise<string> {
  const actor = newActor(v1!, account);
  const login = await openV1(actor, account);
  await checkAssets(actor, login, '/en/login');
  const path = v1Page(account);
  const page = await actor.call('GET', path);
  // A session that V1 does not accept is redirected to the login page.
  requireStatus(page, 200, path);
  if (!page.text.includes('/logout') || !page.text.includes(account.shown))
    throw new CheckError(`${path} does not show the account as signed in`);
  await checkAssets(actor, page, path);
  return path;
}

async function signInV2(account: Account): Promise<string> {
  const actor = newActor(v2!, account);
  const derivedKey = await openV2(actor, account);
  const me = await actor.call('GET', '/v2/auth/me');
  requireStatus(me, 200, '/v2/auth/me');
  const { user: profile } = me.json as {
    user: { username: string; role: string; recoveryCodesConfirmed: boolean };
  };
  if (profile.username !== account.username || profile.role !== account.role)
    throw new CheckError('/v2/auth/me names another account or role');
  // V2 answers 403 to a community admin who has no recovery codes yet, so the
  // first sign-in of a migrated admin creates them.
  if (account.role === 'admin' && !profile.recoveryCodesConfirmed) {
    const codes = await actor.call('POST', '/v2/auth/recovery-codes', {
      json: { currentDerivedKey: derivedKey },
    });
    requireStatus(codes, 201, 'POST /v2/auth/recovery-codes');
  }
  const path = v2Route(account);
  requireStatus(await actor.call('GET', path), 200, path);
  return path;
}

/** Without a session the same addresses must not answer 200. */
async function checkSignedOut(
  side: string,
  base: string,
  pathOf: (account: Account) => string
): Promise<boolean> {
  let ok = true;
  for (const path of new Set(accounts.map(pathOf))) {
    const { status } = await newActor(base, accounts[0]!).call('GET', path);
    const closed = status !== 200;
    ok &&= closed;
    console.log(
      `${closed ? 'ok' : 'not ok'}: ${side} ${path} without a session: ${status}`
    );
  }
  return ok;
}

/** Runs one sign-in; returns whether it worked. */
async function attempt(
  side: string,
  account: Account,
  signIn: (account: Account) => Promise<string>
): Promise<{ ok: boolean; text: string }> {
  try {
    return {
      ok: true,
      text: `${side} user ${account.id} signed in, ${await signIn(account)}: 200`,
    };
  } catch (error) {
    // Other messages could hold an address with a query or part of an answer.
    const reason = error instanceof CheckError ? error.message : 'no answer';
    return { ok: false, text: `${side} user ${account.id}: ${reason}` };
  }
}

let ok = await checkSignedOut('V1', v1, v1Page);
ok = (await checkSignedOut('V2', v2, v2Route)) && ok;
for (const account of accounts)
  for (const [side, signIn] of [
    ['V1', signInV1],
    ['V2', signInV2],
  ] as const) {
    const result = await attempt(side, account, signIn);
    ok &&= result.ok;
    console.log(`${result.ok ? 'ok' : 'not ok'}: ${result.text}`);
  }
for (const [side, signIn] of [
  ['V1', signInV1],
  ['V2', signInV2],
] as const)
  console.log(
    `reported only: ${(await attempt(side, nullEmail, signIn)).text}`
  );
process.exit(ok ? 0 : 1);
