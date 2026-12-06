import { timingSafeEqual } from 'node:crypto';

import { hashPassword, verifyPassword } from 'better-auth/crypto';

const FAST_PREFIX = 'fast$';
const SALT_HEX_RE = /^[0-9a-f]{32}$/;
const DIGEST_HEX_RE = /^[0-9a-f]{64}$/;

const sha256Digest = (saltHex: string, password: string): Uint8Array =>
  new Bun.CryptoHasher('sha256').update(`${saltHex}:${password.normalize('NFKC')}`).digest();

const hashFast = async (password: string): Promise<string> => {
  const saltHex = crypto.getRandomValues(new Uint8Array(16)).toHex();
  return `${FAST_PREFIX}${saltHex}$${sha256Digest(saltHex, password).toHex()}`;
};

const verifyFast = async ({ hash, password }: { hash: string; password: string }): Promise<boolean> => {
  if (!hash.startsWith(FAST_PREFIX)) return verifyPassword({ hash, password });
  const parts = hash.split('$');
  if (parts.length !== 3) return false;
  const [, saltHex, expectedHex] = parts;
  if (!saltHex || !expectedHex || !SALT_HEX_RE.test(saltHex) || !DIGEST_HEX_RE.test(expectedHex)) return false;
  const expected = Uint8Array.fromHex(expectedHex);
  const actual = sha256Digest(saltHex, password);
  return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
};

const FAST_CRYPTO = Object.freeze({ hash: hashFast, verify: verifyFast });
const STD_CRYPTO = Object.freeze({ hash: hashPassword, verify: verifyPassword });

/**
 * Returns password hash/verify primitives, using fast salted SHA-256 only when
 * `fastTest` is enabled by test config.
 */
export function createPasswordCrypto(fastTest: boolean) {
  return fastTest ? FAST_CRYPTO : STD_CRYPTO;
}
