import { timingSafeEqual } from 'node:crypto';

import { hashPassword, verifyPassword } from 'better-auth/crypto';

const [FAST_PREFIX, SALT_RE, DIGEST_RE] = ['fast$', /^[0-9a-f]{32}$/, /^[0-9a-f]{64}$/];
const sha256Digest = (saltHex: string, password: string): Uint8Array =>
  new Bun.CryptoHasher('sha256').update(`${saltHex}:${password.normalize('NFKC')}`).digest();
const hashFast = async (password: string): Promise<string> => {
  const saltHex = crypto.getRandomValues(new Uint8Array(16)).toHex();
  return `${FAST_PREFIX}${saltHex}$${sha256Digest(saltHex, password).toHex()}`;
};
const verifyFast = async ({ hash, password }: { hash: string; password: string }): Promise<boolean> => {
  if (!hash.startsWith(FAST_PREFIX)) return verifyPassword({ hash, password });
  const parts = hash.split('$');
  const [, saltHex, expectedHex] = parts;
  if (parts.length !== 3 || !saltHex || !expectedHex || !SALT_RE.test(saltHex) || !DIGEST_RE.test(expectedHex))
    return false;
  const [expected, actual] = [Uint8Array.fromHex(expectedHex), sha256Digest(saltHex, password)];
  return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
};
const [FAST_CRYPTO, STD_CRYPTO] = [
  Object.freeze({ hash: hashFast, verify: verifyFast }),
  Object.freeze({ hash: hashPassword, verify: verifyPassword }),
];
export const createPasswordCrypto = (fastTest: boolean) => (fastTest ? FAST_CRYPTO : STD_CRYPTO);
