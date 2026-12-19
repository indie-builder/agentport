import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type createDb, repo } from '@agentport/db';

type Db = ReturnType<typeof createDb>['db'];

const RESERVED_EXACT_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'PWD',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'BUN_INSTALL',
  'SANDBOX_API_URL',
  'CLAUDE_CONFIG_DIR',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
]);

const RESERVED_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_', 'AGENTPORT_', 'LD_', 'DYLD_'] as const;

export function isReservedSandboxEnvKey(key: string): boolean {
  if (RESERVED_EXACT_KEYS.has(key)) return true;
  const upper = key.toUpperCase();
  if (RESERVED_EXACT_KEYS.has(upper)) return true;
  return RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix));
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
