import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type createDb, repo } from '@agentport/db';
import { isReservedSandboxEnvKey } from '@agentport/shared';

type Db = ReturnType<typeof createDb>['db'];

export { isReservedSandboxEnvKey };

export function shouldInjectPersonalContext(
  run: { trigger: string; channelId: string | null; metadata?: Record<string, string> | null },
  subject: { kind: string },
): boolean {
  if (subject.kind !== 'user') return false;
  if (run.channelId !== null) return false;
  if (run.trigger !== 'chat') return false;
  if (run.metadata?.embedChannelId || run.metadata?.imChannelId) return false;
  return true;
}

export function mergeUserSandboxEnv(
  baseEnv: Record<string, string>,
  userEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...baseEnv };
  for (const [key, value] of Object.entries(userEnv)) {
    if (isReservedSandboxEnvKey(key) || Object.hasOwn(baseEnv, key)) continue;
    merged[key] = value;
  }
  return merged;
}

export async function loadUserSandboxEnv(
  db: Db,
  userId: string,
  secretKey: string,
  logger: Pick<Logger, 'warn'>,
): Promise<Record<string, string>> {
  const rows = await repo.userEnvVars.listByUser(db, userId, 'sandbox');
  if (rows.length === 0) return {};
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (isReservedSandboxEnvKey(row.key)) {
      logger.warn({ key: row.key, userId }, 'skipping reserved personal env var for sandbox');
      continue;
    }
    try {
      const { value } = await core.decryptSecrets(row.encryptedValue, secretKey);
      if (value !== undefined) out[row.key] = value;
    } catch (err) {
      logger.warn({ err, key: row.key, userId }, 'failed to decrypt personal env var for sandbox');
    }
  }
  return out;
}
