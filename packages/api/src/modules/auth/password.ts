import { hashPassword, verifyPassword } from 'better-auth/crypto';

import type { PasswordCrypto } from '../../http/auth.js';

export type { PasswordCrypto };

export const defaultPasswordCrypto: PasswordCrypto = Object.freeze({
  hash: hashPassword,
  verify: verifyPassword,
});
