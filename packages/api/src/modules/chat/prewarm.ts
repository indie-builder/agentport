import * as C from '@agentport/core';
import { notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { authorizeObject } from '../../http/access.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { publishChatPrewarm } from '../../queue/producer.js';
import * as A from './access.js';

type User = Extract<S.Principal, { kind: 'user' }>;

export interface ChatPrewarmDeps {
  publish?: typeof publishChatPrewarm | undefined;
  now?: (() => number) | undefined;
}

const MAX_LIMITER_ENTRIES = 4096;

function createPrewarmLimiter(cooldownMs = S.CHAT_PREWARM_COOLDOWN_MS) {
  const lastByUser = new Map<string, number>();
  return {
    tryAcquire(businessId: string, now = Date.now()): boolean {
      const prev = lastByUser.get(businessId);
      if (prev !== undefined && now - prev < cooldownMs) return false;
      if (lastByUser.size >= MAX_LIMITER_ENTRIES) {
        for (const [k, ts] of lastByUser) {
          if (now - ts >= cooldownMs) lastByUser.delete(k);
        }
        if (lastByUser.size >= MAX_LIMITER_ENTRIES) {
          const oldest = lastByUser.keys().next().value;
          if (oldest !== undefined) lastByUser.delete(oldest);
        }
      }
      lastByUser.set(businessId, now);
      return true;
    },
    clear() {
      lastByUser.clear();
    },
  };
}

const defaultPrewarmLimiter = createPrewarmLimiter();

export function resetChatPrewarmLimiter(): void {
  defaultPrewarmLimiter.clear();
}

export async function prewarmChat(
  user: User,
  body: { agentId: string; conversationId?: string | undefined },
  c: Ctx,
  deps?: ChatPrewarmDeps,
): Promise<{ accepted: boolean }> {
  const agent = (await repo.agents.getAgent(c.db, body.agentId)) ?? notFound('agent');
  await authorizeObject(c, 'agents.read', { agentId: agent.id }, C.AGENT_SELECTION_MISSING_MESSAGE);
  if (body.conversationId !== undefined) {
    const conv = await A.loadReadableConversation(c, body.conversationId);
    if (conv.agentId !== agent.id) notFound('conversation', S.CONVERSATION_NOT_IN_AGENT_MESSAGE);
  }
  if (!agent.enabled) return { accepted: false };

  const now = deps?.now?.() ?? Date.now();
  if (!defaultPrewarmLimiter.tryAcquire(user.businessId, now)) return { accepted: false };

  const payload = {
    ...(body.conversationId !== undefined && { conversationId: body.conversationId }),
    agentId: agent.id,
    userId: user.businessId,
    requestedAt: now,
  };
  if (!deps?.publish && C.isUnifiedMode()) {
    C.localBus.publish(S.CHAT_PREWARM_CHANNEL, JSON.stringify(payload));
    return { accepted: true };
  }
  const publish = deps?.publish ?? publishChatPrewarm;
  const accepted = await publish(payload);
  return { accepted };
}
