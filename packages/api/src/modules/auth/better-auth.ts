import * as dbS from '@agentport/db';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { username } from 'better-auth/plugins/username';
import { LRUCache } from 'lru-cache';

import { type Config, getTrustedOrigins } from '../../config.js';
import { defaultPasswordCrypto, type PasswordCrypto } from './password.js';
import { AUTH_COOKIE, AUTH_MAX_AGE_SECONDS } from './types.js';

const SESSION_COOKIE_CACHE_MAX_AGE_SECONDS = 60;
const PROCESS_BOOT_ID = crypto.randomUUID().slice(0, 8);
const sessionCacheEpoch = new LRUCache<string, number>({
  max: 10_000,
  ttl: (SESSION_COOKIE_CACHE_MAX_AGE_SECONDS + 30) * 1000,
});
let nextEpoch = 1;

function bumpEpoch(key: string): void {
  sessionCacheEpoch.set(key, nextEpoch);
  nextEpoch += 1;
}

export function invalidateSessionCache(keys: {
  sessionId?: string | undefined;
  userId?: string | undefined;
  businessId?: string | undefined;
}): void {
  if (keys.sessionId) bumpEpoch(`s:${keys.sessionId}`);
  if (keys.userId) bumpEpoch(`u:${keys.userId}`);
  if (keys.businessId) bumpEpoch(`b:${keys.businessId}`);
}

function sessionCacheVersion(sess: { id?: string }, u: Record<string, unknown>): string {
  const s = sess.id ? (sessionCacheEpoch.get(`s:${sess.id}`) ?? 0) : 0;
  const uid = typeof u.id === 'string' ? (sessionCacheEpoch.get(`u:${u.id}`) ?? 0) : 0;
  const biz = typeof u.businessId === 'string' ? (sessionCacheEpoch.get(`b:${u.businessId}`) ?? 0) : 0;
  return s === 0 && uid === 0 && biz === 0 ? PROCESS_BOOT_ID : `${PROCESS_BOOT_ID}:${s}:${uid}:${biz}`;
}

export function createAuth(cfg: Config, db: dbS.Database, passwordCrypto: PasswordCrypto = defaultPasswordCrypto) {
  const s1 = { user: dbS.authUsers, session: dbS.authSessions };
  const schema = { ...s1, account: dbS.authAccounts, verification: dbS.authVerifications };
  const database = drizzleAdapter(db, { provider: 'pg', schema });
  const emailAndPassword = {
    enabled: true,
    disableSignUp: true,
    password: passwordCrypto,
  };
  const session = {
    expiresIn: AUTH_MAX_AGE_SECONDS,
    cookieCache: {
      enabled: true,
      maxAge: SESSION_COOKIE_CACHE_MAX_AGE_SECONDS,
      strategy: 'compact' as const,
      version: (sess: { id: string }, u: Record<string, unknown>) => sessionCacheVersion(sess, u),
    },
  };
  const businessId = { type: 'string' as const, required: true, input: false };
  const disabled = { type: 'boolean' as const, required: false, defaultValue: false, input: false };
  const user = { additionalFields: { businessId, disabled } };
  const u1 = { minUsernameLength: 1, maxUsernameLength: 128, usernameValidator: () => true };
  const plugins = [username({ ...u1, usernameNormalization: false, displayUsername: false })];
  const a1 = { httpOnly: true, sameSite: 'lax' as const, path: '/' };
  const attributes = { ...a1, secure: cfg.NODE_ENV === 'production' };
  const cookies = { session_token: { name: AUTH_COOKIE, attributes }, session_data: { attributes } };
  const advanced = { useSecureCookies: false, cookies };
  const base = {
    baseURL: cfg.SELF_URL,
    secret: cfg.JWT_SECRET,
    trustedOrigins: getTrustedOrigins(cfg),
  };
  return betterAuth({ ...base, database, emailAndPassword, session, user, plugins, advanced });
}
