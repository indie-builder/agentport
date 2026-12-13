import type { Logger } from '@agentport/core/logger';
import { resolveWorkspaceMemoryPolicy } from '@agentport/core/workspace-input';
import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { applyAgentDef, loadChildren, resolveAgentVersionSnapshot } from '../handlers.js';
import { waitClose } from '../queue-worker.js';
import { subscribeSharedChannel } from '../redis-pubsub.js';
import { ensureSessionWorkspace, toHostWorkspacePath } from '../session-workspace.js';
import {
  memoryMountFor,
  type RuntimeEnvironmentResolver,
  type SessionSandboxes,
  type SessionSandboxSpec,
} from './sessions.js';

export const CHAT_PREWARM_CHANNEL = 'agentport:chat:prewarm';
const DEFAULT_PREWARM_MAX_AGE_MS = 5_000;
const DEFAULT_PREWARM_HOLD_MS = 20_000;
const CLOSE_DRAIN_MS = 5_000;

const chatPrewarmMessageSchema = z.object({
  conversationId: z.string().min(1).optional(),
  agentId: z.string().min(1),
  userId: z.string().min(1),
  requestedAt: z.number().finite(),
});

export type ChatPrewarmMessage = z.infer<typeof chatPrewarmMessageSchema>;

export interface PrewarmConsumer {
  close(timeoutMs?: number): Promise<void>;
}

export interface PrewarmConsumerOptions {
  logger: Logger;
  sessions: Pick<SessionSandboxes, 'hasSession' | 'canPrewarm' | 'prewarm'>;
  prepareSpec: (msg: ChatPrewarmMessage, signal: AbortSignal) => Promise<SessionSandboxSpec | null>;
  channel?: string;
  maxMessageAgeMs?: number;
  holdMs?: number;
  now?: () => number;
  redisUrl?: string;
}

export async function startPrewarmConsumer(opts: PrewarmConsumerOptions): Promise<PrewarmConsumer> {
  const {
    logger,
    sessions,
    prepareSpec,
    channel = CHAT_PREWARM_CHANNEL,
    maxMessageAgeMs = DEFAULT_PREWARM_MAX_AGE_MS,
    holdMs = DEFAULT_PREWARM_HOLD_MS,
    now = Date.now,
    redisUrl,
  } = opts;
  const closing = new AbortController();
  const inFlightUsers = new Set<string>();
  const inFlightTasks = new Set<Promise<void>>();
  let closed = false;

  const handle = async (msg: ChatPrewarmMessage) => {
    try {
      if (closing.signal.aborted) return;
      const spec = await prepareSpec(msg, closing.signal);
      if (!spec || closing.signal.aborted) return;
      if (sessions.hasSession(spec.conversationId) || !sessions.canPrewarm()) return;
      await sessions.prewarm(spec, closing.signal, holdMs);
    } catch (err) {
      if (!closing.signal.aborted) {
        logger.debug({ err, agentId: msg.agentId, conversationId: msg.conversationId }, 'chat prewarm failed');
      }
    } finally {
      inFlightUsers.delete(msg.userId);
    }
  };

  const listener = (payload: string, ch: string) => {
    if (ch !== channel || closed) return;
    const msg = S.parseJsonAs(payload, chatPrewarmMessageSchema);
    if (!msg) return;
    if (now() - msg.requestedAt > maxMessageAgeMs) return;
    if (inFlightUsers.has(msg.userId)) return;
    if (msg.conversationId && (sessions.hasSession(msg.conversationId) || !sessions.canPrewarm())) return;

    inFlightUsers.add(msg.userId);
    const task = handle(msg);
    inFlightTasks.add(task);
    void task.finally(() => inFlightTasks.delete(task));
  };

  const sub = subscribeSharedChannel(channel, listener, {
    logger,
    ...(redisUrl ? { redisUrl } : {}),
  });
  await sub.ready.catch(async (err) => {
    await sub.close();
    throw err;
  });

  return {
    async close(timeoutMs = CLOSE_DRAIN_MS) {
      if (closed) return;
      closed = true;
      closing.abort();
      const drain = sub.close().then(() => Promise.allSettled(inFlightTasks));
      await waitClose(drain, timeoutMs);
    },
  };
}

export function createDbPrewarmSpecResolver(deps: {
  db: Database;
  logger: Logger;
  workspacesDir: string;
  hostWorkspacesDir: string;
  resolveRuntimeEnvironment: RuntimeEnvironmentResolver;
  ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
}): (msg: ChatPrewarmMessage, signal: AbortSignal) => Promise<SessionSandboxSpec | null> {
  const { db, logger, workspacesDir, hostWorkspacesDir, resolveRuntimeEnvironment, ensureImage } = deps;
  const { agents: AG, conversations: CV } = schema;
  const hp = (d: string) => toHostWorkspacePath({ workspacesDir, hostWorkspacesDir }, d);

  return async (msg, signal) => {
    if (signal.aborted) return null;
    const [identity, access, relation, [agent]] = await Promise.all([
      repo.access.getIdentity(db, msg.userId),
      repo.access.getUserAccess(db, msg.userId),
      repo.access.getAgentRelation(db, msg.agentId, msg.userId),
      db.select().from(AG).where(eq(AG.id, msg.agentId)).limit(1),
    ]);
    if (signal.aborted || !identity?.accountActive || relation.inactive || !agent) return null;
    if (!S.agentPermissionAllows(access.grants, 'agents.use', relation, msg.userId)) return null;

    const def = await resolveAgentVersionSnapshot(
      db,
      { agentId: agent.id, agentVersion: agent.publishedVersion, definitionSnapshot: null },
      { logger },
    );
    if (signal.aborted) return null;
    if (def && !def.resources.runtimeEnvironment) return null;
    const eff = def ? applyAgentDef(def) : agent;
    const defRte = def?.resources.runtimeEnvironment;
    const runtimeEnvironmentId = defRte?.id ?? eff.runtimeEnvironmentId;
    const rteVer = !def || agent.isDefault ? {} : { runtimeEnvironmentVersionId: defRte?.versionId ?? null };

    if (!msg.conversationId) {
      const rte = await resolveRuntimeEnvironment(runtimeEnvironmentId, rteVer.runtimeEnvironmentVersionId);
      if (!signal.aborted) await ensureImage(rte.imageId, signal);
      return null;
    }

    const [conv] = await db
      .select({ id: CV.id, createdBy: CV.createdBy, channelId: CV.channelId })
      .from(CV)
      .where(and(eq(CV.id, msg.conversationId), eq(CV.agentId, msg.agentId)))
      .limit(1);
    if (signal.aborted || !conv || conv.channelId !== null) return null;
    const canCreateConv = access.grants.some(
      (g) =>
        g.permissionId === 'conversations.create' &&
        (g.scope === 'platform' || (g.scope === 'own_data' && conv.createdBy === msg.userId)),
    );
    if (!canCreateConv) return null;

    const memoryPolicy = resolveWorkspaceMemoryPolicy(def?.memoryPolicy ?? agent.memoryPolicy, {
      mode: 'run',
      channelId: null,
    });
    const personalBizId = memoryPolicy.injectPersonalMemory ? msg.userId : undefined;
    const children = await loadChildren(db, msg.agentId, def);
    if (signal.aborted) return null;
    const subSlugs = children.map((c) => c.row.slug);
    const p = await ensureSessionWorkspace(workspacesDir, eff.slug, msg.conversationId, personalBizId, subSlugs);
    const subAgentMemoryDirs = p.subAgentMemoryDirs.map((d) => ({ slug: d.slug, memoryDir: hp(d.memoryDir) }));
    return {
      agentId: msg.agentId,
      conversationId: msg.conversationId,
      runtimeEnvironmentId,
      ...rteVer,
      workspaceDir: hp(p.workspaceDir),
      outputsDir: hp(p.outputsDir),
      inputsDir: hp(p.inputsDir),
      ...memoryMountFor(memoryPolicy, hp(p.memoryDir)),
      sessionsDir: hp(p.sessionsDir),
      ...(p.personalDir ? { personalDir: hp(p.personalDir) } : {}),
      subAgentMemoryDirs,
    };
  };
}
