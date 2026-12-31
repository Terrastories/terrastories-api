/**
 * The fixture accounts and how each server signs them in. Used by the scripts
 * that run inside the V2 container of the sandbox.
 */
import { Actor, type Reply } from '../../walkthrough/client.js';
import { loginMaterial, type PreloginAnswer } from '../../walkthrough/kdf.js';
import { loginForm } from '../v1-pages.js';

export interface Account {
  id: number;
  username: string;
  password: string;
  role: string;
  /** What V1 shows as the name of the signed-in user. */
  shown: string;
}

// Synthetic accounts, documented in tests/fixtures/rails/README.md.
export const accounts: Account[] = [
  {
    id: 21,
    username: 'member_rio',
    password: 'fixture-pass-member-2026',
    role: 'member',
    shown: 'member_rio',
  },
  {
    id: 22,
    username: 'editor_rio',
    password: 'fixture-pass-editor-2026',
    role: 'editor',
    shown: 'Editor Rio',
  },
  {
    id: 23,
    username: 'admin_rio',
    password: 'fixture-pass-admin-2026',
    role: 'admin',
    shown: 'Admin Rio',
  },
  {
    id: 24,
    username: 'superadmin',
    password: 'fixture-pass-super-2026',
    role: 'super_admin',
    shown: 'System Admin',
  },
  {
    id: 25,
    username: 'member_sierra',
    password: 'fixture-pass-sierra-2026',
    role: 'member',
    shown: 'Miembro Sierra',
  },
];

// No email. Which sides accept it is reported, and does not fail the check.
export const nullEmail: Account = {
  id: 27,
  username: 'nullemail_user',
  password: 'fixture-pass-nullemail-2026',
  role: 'viewer',
  shown: 'Null Email User',
};

export class CheckError extends Error {}

export function requireStatus(
  reply: Reply,
  status: number,
  what: string
): void {
  if (reply.status === status) return;
  const location = reply.headers.get('location');
  const target = location
    ? ` to ${new URL(location, 'http://v1.invalid').pathname}`
    : '';
  throw new CheckError(`${what} answered ${reply.status}${target}`);
}

export const newActor = (base: string, account: Account) =>
  new Actor(base, account.username, account.role, () => {});

/** Returns the login page. */
export async function signInV1(actor: Actor, account: Account): Promise<Reply> {
  const login = await actor.call('GET', '/en/login');
  requireStatus(login, 200, '/en/login');
  const { action, token } = loginForm(login.text);
  const answer = await actor.call('POST', action, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    rawBody: new TextEncoder().encode(
      new URLSearchParams({
        authenticity_token: token,
        'user[login]': account.username,
        'user[password]': account.password,
      }).toString()
    ),
  });
  // V1 answers a wrong password with 200 and the form again.
  requireStatus(answer, 302, 'POST ' + action);
  return login;
}

/** Returns the key that the account has after the sign-in. */
export async function signInV2(
  actor: Actor,
  account: Account
): Promise<string> {
  const identifier = account.username;
  const prelogin = await actor.call('POST', '/v2/auth/prelogin', {
    json: { identifier },
  });
  requireStatus(prelogin, 200, 'POST /v2/auth/prelogin');
  // As a browser does: the first sign-in also replaces the Rails key.
  const material = await loginMaterial(
    account.password,
    prelogin.json as PreloginAnswer
  );
  const login = await actor.call('POST', '/v2/auth/login', {
    json: { identifier, ...material },
  });
  requireStatus(login, 200, 'POST /v2/auth/login');
  return material.upgrade?.derivedKey ?? material.derivedKey;
}
