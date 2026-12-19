import * as core from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { isRecord } from '@agentport/core/record';
import { type createDb, repo } from '@agentport/db';
import * as S from '@agentport/shared';
import { isReservedSandboxEnvKey } from '@agentport/shared';

import { getSharedPublisher } from '../redis-pubsub.js';

type Db = ReturnType<typeof createDb>['db'];

const HEADER_VAR_RE = /\$\{(USER_ENV|SESSION_SECRET):([A-Za-z_][A-Za-z0-9_]*)\}/g;

export interface McpHeaderSecretContext {
  userEnv: Readonly<Record<string, string>>;
  sessionSecrets: Readonly<Record<string, string>>;
}

export function interpolateMcpHeaders(
  headers: Readonly<Record<string, string>>,
  ctx: McpHeaderSecretContext,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [headerName, rawValue] of Object.entries(headers)) {
    out[headerName] = rawValue.replace(HEADER_VAR_RE, (fullMatch, kind: string, key: string) => {
      if (isReservedSandboxEnvKey(key)) return fullMatch;
      if (kind === 'SESSION_SECRET') {
        if (Object.hasOwn(ctx.sessionSecrets, key)) return ctx.sessionSecrets[key] ?? fullMatch;
        if (Object.hasOwn(ctx.userEnv, key)) return ctx.userEnv[key] ?? fullMatch;
        return fullMatch;
      }
      if (Object.hasOwn(ctx.userEnv, key)) return ctx.userEnv[key] ?? fullMatch;
      return fullMatch;
    });
  }
  return out;
}

export interface WorkspaceMcpServerItem {
  id: string;
  name: string;
  kind: S.AgentDefinitionServer['kind'];
  entry: S.McpJsonArtifactEntry;
}

export function applyMcpHeaderInterpolation(
  servers: readonly WorkspaceMcpServerItem[],
  ctx: McpHeaderSecretContext,
): { servers: WorkspaceMcpServerItem[]; changed: boolean } {
  let changed = false;
  const next = servers.map((s) => {
    if (s.kind !== 'http' || s.entry.type !== 'http') return s;
    const interpolated = interpolateMcpHeaders(s.entry.headers, ctx);
    let headersChanged = false;
    for (const [k, v] of Object.entries(interpolated)) {
      if (s.entry.headers[k] !== v) {
        headersChanged = true;
        break;
      }
    }
    if (!headersChanged) return s;
    changed = true;
    return {
      ...s,
      entry: {
        ...s.entry,
        headers: interpolated,
      },
    };
  });
  return { servers: next, changed };
}

export async function loadUserMcpHeaderEnv(
  db: Db,
  userId: string,
  secretKey: string,
  logger: Pick<Logger, 'warn'>,
): Promise<Record<string, string>> {
  const rows = await repo.userEnvVars.listByUser(db, userId, 'mcp_header');
  if (rows.length === 0) return {};
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (isReservedSandboxEnvKey(row.key)) {
      logger.warn({ key: row.key, userId }, 'skipping reserved personal env var for mcp header');
      continue;
    }
    try {
      const { value } = await core.decryptSecrets(row.encryptedValue, secretKey);
      if (value !== undefined) out[row.key] = value;
    } catch (err) {
      logger.warn({ err, key: row.key, userId }, 'failed to decrypt personal env var for mcp header');
    }
  }
  return out;
}

export async function loadConversationSessionSecrets(
  redisUrl: string,
  conversationId: string,
  secretKey: string,
  logger: Pick<Logger, 'warn'>,
  readRaw?: (key: string) => Promise<string | null>,
): Promise<Record<string, string>> {
  const redisKey = `chat:session_secrets:${conversationId}`;
  let raw: string | null = null;
  try {
    if (readRaw) {
      raw = await readRaw(redisKey);
    } else {
      const client = getSharedPublisher(undefined, redisUrl);
      const val = await client.get(redisKey);
      raw = typeof val === 'string' ? val : null;
    }
  } catch (err) {
    logger.warn({ err, conversationId }, 'failed to read conversation session secrets from redis');
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const entries = isRecord(parsed.entries) ? parsed.entries : parsed;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (isReservedSandboxEnvKey(key)) continue;
    if (!isRecord(entry) || typeof entry.encryptedValue !== 'string') continue;
    try {
      const { value } = await core.decryptSecrets(entry.encryptedValue, secretKey);
      if (value !== undefined) out[key] = value;
    } catch (err) {
      logger.warn({ err, key, conversationId }, 'failed to decrypt conversation session secret');
    }
  }
  return out;
}

export function resolveEffectiveRunOptions(input: {
  agentModel: string;
  agentEffort: string | null | undefined;
  metadata?: Record<string, string> | null | undefined;
  defaultChatModel?: string | null | undefined;
}): { model: string; effort?: S.SandboxTaskInput['effort'] } {
  const modelOverride = input.metadata?.modelOverride?.trim();
  const agentModel = input.agentModel.trim();
  const fallbackModel = input.defaultChatModel?.trim();
  const model = modelOverride || agentModel || fallbackModel || input.agentModel;

  const effortOverrideRaw = input.metadata?.effortOverride?.trim();
  const parsedOverride = effortOverrideRaw ? S.effortSchema.safeParse(effortOverrideRaw) : null;
  if (parsedOverride?.success) {
    return { model, effort: parsedOverride.data };
  }
  const parsedAgentEffort = input.agentEffort ? S.effortSchema.safeParse(input.agentEffort) : null;
  return parsedAgentEffort?.success ? { model, effort: parsedAgentEffort.data } : { model };
}
