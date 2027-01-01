import { describe, expect, it } from 'vitest';
import {
  ARGON2ID_ALGORITHM,
  POLICY_PARAMS,
  RAILS_BCRYPT_ALGORITHM,
  argonDerivedKey,
  railsBcryptKey,
  type PreloginAnswer,
} from '../../scripts/walkthrough/kdf.js';
import * as page from '../public/js/kdf.js';

/**
 * The keys the page derives in the browser must be the keys the walkthrough
 * derives in Node (scripts/walkthrough/kdf.ts): the API compares a hash of
 * the key, so one other byte is a refused sign-in.
 */

const salt16 = Buffer.from('0123456789abcdef').toString('base64');
/** A Rails salt as the API returns it: 22 characters (16 zero bytes). */
const salt22 = `${'a'.repeat(21)}O`;

const words = [
  'correct horse battery staple',
  'Senha com acentuação: ção, é, ã, ü',
  '日本語のパスワード',
  'x'.repeat(100),
  'é'.repeat(40),
  // 73 bytes: the cut at byte 72 falls inside a character.
  'a' + 'é'.repeat(36),
  'ß'.repeat(72),
];

describe('the derived keys of the page equal those of the walkthrough', () => {
  it.each(words)('argon2id, password %j', async (password) => {
    expect(await page.argonDerivedKey(password, salt16, POLICY_PARAMS)).toBe(
      await argonDerivedKey(password, salt16, POLICY_PARAMS)
    );
  });

  it.each(words)('bcrypt, password %j', async (password) => {
    expect(await page.railsBcryptKey(password, salt22, 10)).toBe(
      await railsBcryptKey(password, salt22, 10)
    );
  });

  it('a bcrypt key is the Rails form: $2a$, the cost, the salt, 31 characters', async () => {
    const key = await page.railsBcryptKey('pw', salt22, 4);
    expect(key).toMatch(/^\$2a\$04\$a{21}O[./A-Za-z0-9]{31}$/);
  });

  it('a V1 answer gives the bcrypt key and an Argon2id upgrade', async () => {
    const password = 'é'.repeat(40);
    const material = await page.loginMaterial(password, {
      algorithm: RAILS_BCRYPT_ALGORITHM,
      salt: salt22,
      params: { cost: 10 },
    } satisfies PreloginAnswer);
    expect(material.derivedKey).toBe(
      await railsBcryptKey(password, salt22, 10)
    );
    expect(material.upgrade?.algorithm).toBe(ARGON2ID_ALGORITHM);
    expect(material.upgrade?.params).toEqual(POLICY_PARAMS);
    expect(material.upgrade?.derivedKey).toBe(
      await argonDerivedKey(
        password,
        material.upgrade!.salt,
        material.upgrade!.params
      )
    );
  });

  it('an Argon2id answer gives one key and no upgrade', async () => {
    const material = await page.loginMaterial('pw', {
      algorithm: ARGON2ID_ALGORITHM,
      salt: salt16,
      params: POLICY_PARAMS,
    } satisfies PreloginAnswer);
    expect(material).toEqual({
      derivedKey: await argonDerivedKey('pw', salt16, POLICY_PARAMS),
    });
  });

  // The page asks for two keys at once (a password change stretches the old
  // and the new password together): the libraries must keep them apart.
  it('keys asked for at the same time are right too', async () => {
    const passwords = ['one', 'two', 'Senha ção', '日本語', 'x'.repeat(80)];
    const together = await Promise.all([
      ...passwords.map((password) =>
        page.argonDerivedKey(password, salt16, POLICY_PARAMS)
      ),
      ...passwords.map((password) => page.railsBcryptKey(password, salt22, 4)),
    ]);
    for (const [at, password] of passwords.entries()) {
      expect(together[at]).toBe(
        await argonDerivedKey(password, salt16, POLICY_PARAMS)
      );
      expect(together[at + passwords.length]).toBe(
        await railsBcryptKey(password, salt22, 4)
      );
    }
  });

  it('a new verifier is the API shape with a fresh 16-byte salt', async () => {
    const verifier = await page.newVerifier('pw');
    expect(verifier.algorithm).toBe(ARGON2ID_ALGORITHM);
    expect(verifier.params).toEqual(POLICY_PARAMS);
    expect(Buffer.from(verifier.salt, 'base64')).toHaveLength(16);
    expect(verifier.derivedKey).toBe(
      await argonDerivedKey('pw', verifier.salt, verifier.params)
    );
    expect((await page.newVerifier('pw')).salt).not.toBe(verifier.salt);
  });
});
