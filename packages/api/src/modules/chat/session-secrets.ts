import { decryptSecrets, encryptSecrets, fail } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import * as S from '@agentport/shared';

import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { getSharedRedis } from '../../redis/client.js';
import { loadReadableConversation, loadWritableConversation } from './access.js';

export const SESSION_SECRETS_TTL_SEC = 86_400;
const auditConv = domainAudit('conversation');

export const sessionSecretsRedisKey = (conversationId: string): string => `chat:session_secrets:${conversationId}`;

export function maskSessionSecretValue(plaintext: string): string {
  if (plaintext.length <= 6) return '••••';
  return `••••${plaintext.slice(-4)}`;
}

interface StoredSecretEntry {
  encryptedValue: string;
  updatedAt: string;
}

type StoredSecretMap = Record<string, StoredSecretEntry>;

export interface SessionSecretsStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  del(key: string): Promise<void>;
}

function redisStoreFor(redisUrl: string): SessionSecretsStore {
  return {
    async get(key) {
      const client = await getSharedRedis(redisUrl);
      const val = await client.get(key);
      return typeof val === 'string' ? val : null;
    },
    async set(key, value, ttlSec) {
      const client = await getSharedRedis(redisUrl);
      await client.send('SET', [key, value, 'EX', String(ttlSec)]);
    },
    async del(key) {
      const client = await getSharedRedis(redisUrl);
      await client.del(key);
    },
  };
}

function parseStoredSecretMap(raw: string | null): StoredSecretMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const entries = isRecord(parsed.entries) ? parsed.entries : parsed;
    const out: StoredSecretMap = {};
    for (const [k, v] of Object.entries(entries)) {
      if (isRecord(v) && typeof v.encryptedValue === 'string' && typeof v.updatedAt === 'string') {
        out[k] = { encryptedValue: v.encryptedValue, updatedAt: v.updatedAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function listSessionSecrets(
  c: RequestContext,
  conversationId: string,
  store?: SessionSecretsStore,
): Promise<{ items: S.SessionSecretItem[] }> {
  await loadReadableConversation(c, conversationId);
  c.responseHeaders.set('cache-control', 'no-store');
  const backing = store ?? redisStoreFor(c.config.REDIS_URL);
  const map = parseStoredSecretMap(await backing.get(sessionSecretsRedisKey(conversationId)));
  const items: S.SessionSecretItem[] = [];
  for (const key of Object.keys(map).sort()) {
    const entry = map[key];
    if (!entry) continue;
    let maskedValue = '••••';
    try {
      const { value } = await decryptSecrets(entry.encryptedValue, c.config.APP_SECRET_KEY);
      if (value !== undefined && value.length > 0) maskedValue = maskSessionSecretValue(value);
    } catch {
      maskedValue = '••••';
    }
    items.push({ key, maskedValue, updatedAt: entry.updatedAt });
  }
  return { items };
}

export async function upsertSessionSecret(
  c: RequestContext,
  conversationId: string,
  body: S.SessionSecretUpsertInput,
  store?: SessionSecretsStore,
): Promise<S.SessionSecretItem> {
  await loadWritableConversation(c, conversationId);
  c.responseHeaders.set('cache-control', 'no-store');
  if (S.isReservedSandboxEnvKey(body.key)) {
    fail('INVALID_INPUT', `会话密钥 ${body.key} 为系统保留键，禁止自定义`, { path: '/body/key' });
  }
  const backing = store ?? redisStoreFor(c.config.REDIS_URL);
  const redisKey = sessionSecretsRedisKey(conversationId);
  const map = parseStoredSecretMap(await backing.get(redisKey));
  const encryptedValue = await encryptSecrets({ value: body.value }, c.config.APP_SECRET_KEY);
  const updatedAt = new Date().toISOString();
  map[body.key] = { encryptedValue, updatedAt };
  await backing.set(redisKey, JSON.stringify({ version: 1, entries: map }), SESSION_SECRETS_TTL_SEC);
  await auditConv(c, 'session_secret.upserted', conversationId, { key: body.key });
  return { key: body.key, maskedValue: maskSessionSecretValue(body.value), updatedAt };
}

export async function deleteSessionSecret(
  c: RequestContext,
  conversationId: string,
  secretKeyName: string,
  store?: SessionSecretsStore,
): Promise<void> {
  await loadWritableConversation(c, conversationId);
  c.responseHeaders.set('cache-control', 'no-store');
  const backing = store ?? redisStoreFor(c.config.REDIS_URL);
  const redisKey = sessionSecretsRedisKey(conversationId);
  const map = parseStoredSecretMap(await backing.get(redisKey));
  if (!(secretKeyName in map)) return;
  delete map[secretKeyName];
  if (Object.keys(map).length === 0) {
    await backing.del(redisKey);
  } else {
    await backing.set(redisKey, JSON.stringify({ version: 1, entries: map }), SESSION_SECRETS_TTL_SEC);
  }
  await auditConv(c, 'session_secret.deleted', conversationId, { key: secretKeyName });
}

export async function clearSessionSecretsForConversations(
  redisUrl: string,
  conversationIds: readonly string[],
): Promise<void> {
  if (conversationIds.length === 0) return;
  const client = await getSharedRedis(redisUrl);
  await Promise.all(conversationIds.map((id) => client.del(sessionSecretsRedisKey(id)).catch(() => undefined)));
}
