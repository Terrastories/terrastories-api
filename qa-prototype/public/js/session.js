/**
 * Who is signed in and what the API says about the community, in memory only:
 * nothing here goes to localStorage. Sign-in, sign-out and the step-ups.
 */
import { api } from './api.js';

export const session = {
  user: null,
  /** The community as GET /v2/community gives it; its name is never written in the code. */
  community: null,
  /** An admin with no recovery codes: the API lets only /v2/auth/* through. */
  gated: false,
  /** What was typed to sign in: the name, and the community when one was needed. */
  typed: '',
  typedCommunity: '',
  get identifier() {
    return this.typed || this.user?.username || this.user?.email || '';
  },
};

export const isEditor = () => ['editor', 'admin'].includes(session.user?.role);
export const isAdmin = () => session.user?.role === 'admin';

// ---- stretching in a worker -----------------------------------------------

let worker;
let jobs = 0;

/** Runs one function of kdf.js in a worker; on the page itself when no worker can run. */
export function stretch(job, ...args) {
  const here = () => import('./kdf.js').then((kdf) => kdf[job](...args));
  if (typeof Worker === 'undefined') return here();
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = worker ??= new Worker(
        new URL('./kdf-worker.js', import.meta.url),
        { type: 'module' }
      );
    } catch {
      return here().then(resolve, reject);
    }
    const id = ++jobs;
    const done = (outcome) => {
      target.removeEventListener('message', onMessage);
      target.removeEventListener('error', failed);
      outcome();
    };
    // Only the answer of this job: another one may be in flight (a password
    // change stretches two passwords), and each must get its own key.
    const onMessage = ({ data }) => {
      if (data.id !== id) return;
      done(() =>
        data.error ? reject(new Error(data.error)) : resolve(data.value)
      );
    };
    const failed = () =>
      done(() => {
        if (worker === target) worker = undefined;
        here().then(resolve, reject);
      });
    target.addEventListener('message', onMessage);
    target.addEventListener('error', failed);
    target.postMessage({ id, job, args });
  });
}

// ---- the calls -------------------------------------------------------------

/** Asks how to stretch the password of the signed-in account. */
const prelogin = (locate = {}) =>
  api('POST', '/v2/auth/prelogin', {
    identifier: session.identifier,
    communitySlug:
      session.community?.slug || session.typedCommunity || undefined,
    ...locate,
  });

/** Sign in with a password (also an old V1 password: the answer of the API says how to stretch it). */
export async function signIn({ password, ...typed }) {
  const identifier = typed.identifier.trim();
  const community = typed.community.trim();
  session.typed = identifier;
  session.typedCommunity = community;
  session.community = null;
  const locate = {
    identifier,
    ...(community ? { communitySlug: community } : {}),
  };
  const material = await stretch(
    'loginMaterial',
    password,
    await prelogin(locate)
  );
  return enter(
    (await api('POST', '/v2/auth/login', { ...locate, ...material })).user
  );
}

/** Sign in with a one-time code of an admin and a new password of one's own. */
export async function signInWithCode({ password, ...typed }) {
  const identifier = typed.identifier.trim();
  const code = typed.code.trim();
  session.typed = identifier;
  session.community = null;
  const password_ = await stretch('newVerifier', password);
  const { user } = await api('POST', '/v2/auth/recovery/redeem', {
    code,
    ...(identifier ? { identifier } : {}),
    password: password_,
  });
  return enter(user);
}

/** Reads the community for this session; an admin with no recovery codes stops at the gate. */
export async function enter(user) {
  session.user = user;
  session.community = null;
  session.gated = false;
  if (!user?.communityId) return;
  try {
    session.community = (await api('GET', '/v2/community')).data;
  } catch (error) {
    if (error.status !== 403 || error.body?.code !== 'recovery_codes_required')
      throw error;
    session.gated = true;
  }
}

/** Reads the community again: its points and filters follow every change of a place or a story. */
export async function refreshCommunity() {
  session.community = (await api('GET', '/v2/community')).data;
}

/** Ends the session; one the API already ended (401) is ended all the same. */
export async function signOut() {
  try {
    await api('POST', '/v2/auth/logout', undefined, [401]);
  } catch (error) {
    if (error.status !== 401) throw error;
  }
  for (const key of ['user', 'community', 'typed', 'typedCommunity'])
    session[key] = null;
  session.gated = false;
}

/** The stretched current password, for a step-up. */
export const currentKey = async (password) =>
  (await stretch('loginMaterial', password, await prelogin())).derivedKey;

/** Generates the recovery codes of the admin (a step-up); the API shows them once. */
export const recoveryCodes = async (password) =>
  (
    await api('POST', '/v2/auth/recovery-codes', {
      currentDerivedKey: await currentKey(password),
    })
  ).data;

/** Changes the own password: the current one is stretched again in the same request. */
export async function changePassword(current, next) {
  const [currentDerivedKey, verifier] = await Promise.all([
    currentKey(current),
    stretch('newVerifier', next),
  ]);
  return api('POST', '/v2/auth/password', { currentDerivedKey, ...verifier });
}
