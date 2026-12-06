import * as dbS from '@agentport/db';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { username } from 'better-auth/plugins/username';

import { type Config, getTrustedOrigins } from '../../config.js';
import { createPasswordCrypto } from './password.js';
import { AUTH_COOKIE, AUTH_MAX_AGE_SECONDS } from './types.js';

export function createAuth(cfg: Config, db: dbS.Database) {
  const s1 = { user: dbS.authUsers, session: dbS.authSessions };
  const schema = { ...s1, account: dbS.authAccounts, verification: dbS.authVerifications };
  const database = drizzleAdapter(db, { provider: 'pg', schema });
  const emailAndPassword = {
    enabled: true,
    disableSignUp: true,
    password: createPasswordCrypto(cfg.FAST_TEST_PASSWORD_HASH),
  };
  const session = { expiresIn: AUTH_MAX_AGE_SECONDS };
  const businessId = { type: 'string' as const, required: true, input: false };
  const disabled = { type: 'boolean' as const, required: false, defaultValue: false, input: false };
  const user = { additionalFields: { businessId, disabled } };
  const u1 = { minUsernameLength: 1, maxUsernameLength: 128, usernameValidator: () => true };
  const plugins = [username({ ...u1, usernameNormalization: false, displayUsername: false })];
  const a1 = { httpOnly: true, sameSite: 'lax' as const, path: '/' };
  const attributes = { ...a1, secure: cfg.NODE_ENV === 'production' };
  const cookies = { session_token: { name: AUTH_COOKIE, attributes } };
  const advanced = { useSecureCookies: false, cookies };
  const base = {
    baseURL: cfg.SELF_URL,
    secret: cfg.JWT_SECRET,
    trustedOrigins: getTrustedOrigins(cfg),
  };
  return betterAuth({ ...base, database, emailAndPassword, session, user, plugins, advanced });
}
