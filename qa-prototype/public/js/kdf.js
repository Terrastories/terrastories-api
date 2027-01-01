/**
 * Password stretching of the page, the same as scripts/walkthrough/kdf.ts:
 * the API never gets a password, only a key derived here. The two hash-wasm
 * bundles (vendor/hash-wasm) are loaded on the first call. Nothing here needs
 * a page, so a unit test loads this file in Node.
 */

export const ARGON2ID_ALGORITHM = 'client-argon2id+sha256';
export const RAILS_BCRYPT_ALGORITHM = 'client-bcrypt-rails+sha256';
export const POLICY_PARAMS = Object.freeze({
  memoryKiB: 19 * 1024,
  iterations: 2,
  parallelism: 1,
});

const utf8 = new TextEncoder();
let loading;

/** In a page the bundles write to globalThis.hashwasm; a module runner that
 * hands them `exports` gets the functions on the imported namespace. */
const from = (bundle, name) => bundle[name] ?? globalThis.hashwasm[name];

const wasm = () =>
  (loading ??= Promise.all([
    import('../vendor/hash-wasm/argon2.umd.min.js'),
    import('../vendor/hash-wasm/bcrypt.umd.min.js'),
  ]).then(([argon2, bcrypt]) => ({
    argon2id: from(argon2, 'argon2id'),
    bcrypt: from(bcrypt, 'bcrypt'),
  })));

const bytesOf = (base64) =>
  Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** Argon2id(password, salt, params) as a 64-hex derived key. */
export async function argonDerivedKey(password, saltBase64, params) {
  const { argon2id } = await wasm();
  return argon2id({
    password: utf8.encode(password),
    salt: bytesOf(saltBase64),
    iterations: Number(params.iterations),
    parallelism: Number(params.parallelism),
    memorySize: Number(params.memoryKiB),
    hashLength: 32,
    outputType: 'hex',
  });
}

const BCRYPT64 =
  './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** The 22 characters of a Rails salt stand for the 16 bytes bcrypt uses. */
function bcryptSalt(salt22) {
  const bytes = new Uint8Array(16);
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const char of salt22) {
    const digit = BCRYPT64.indexOf(char);
    if (digit < 0) throw new Error('The salt is not the Rails form');
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = (value >> bits) & 255;
    }
  }
  return bytes;
}

/** Rails has_secure_password hash, recomputed with the stored salt and cost. */
export async function railsBcryptKey(password, salt22, cost) {
  const { bcrypt } = await wasm();
  // Byte-exact with Rails: bcrypt reads at most the first 72 bytes.
  const bytes = utf8.encode(password).subarray(0, 72);
  return bcrypt({
    password: bytes,
    salt: bcryptSalt(salt22),
    costFactor: Number(cost),
    outputType: 'encoded',
  });
}

/** A fresh Argon2id verifier for a new password (enrolment, change, code). */
export async function newVerifier(password) {
  const salt = btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))
  );
  const params = { ...POLICY_PARAMS };
  return {
    algorithm: ARGON2ID_ALGORITHM,
    salt,
    params,
    derivedKey: await argonDerivedKey(password, salt, params),
  };
}

/** What the sign-in form sends for this prelogin answer. */
export async function loginMaterial(password, answer) {
  if (answer.algorithm === RAILS_BCRYPT_ALGORITHM) {
    return {
      derivedKey: await railsBcryptKey(
        password,
        answer.salt,
        answer.params.cost
      ),
      upgrade: await newVerifier(password),
    };
  }
  return {
    derivedKey: await argonDerivedKey(password, answer.salt, answer.params),
  };
}
