// The shapes of kdf.js for the unit test that loads it in Node.

export interface Verifier {
  algorithm: 'client-argon2id+sha256';
  salt: string;
  params: { memoryKiB: number; iterations: number; parallelism: number };
  derivedKey: string;
}

export interface PreloginAnswer {
  algorithm: string;
  salt: string;
  params: Record<string, unknown>;
}

export const ARGON2ID_ALGORITHM: 'client-argon2id+sha256';
export const RAILS_BCRYPT_ALGORITHM: 'client-bcrypt-rails+sha256';
export const POLICY_PARAMS: Readonly<{
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}>;

export function argonDerivedKey(
  password: string,
  saltBase64: string,
  params: Record<string, unknown>
): Promise<string>;
export function railsBcryptKey(
  password: string,
  salt22: string,
  cost: number
): Promise<string>;
export function newVerifier(password: string): Promise<Verifier>;
export function loginMaterial(
  password: string,
  answer: PreloginAnswer
): Promise<{ derivedKey: string; upgrade?: Verifier }>;
