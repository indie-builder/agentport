import { isAppError } from '@agentport/core';
import { repo } from '@agentport/db';
import type { PersonalOutputItem, PersonalOutputList } from '@agentport/shared';

import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { listWorkspaceOutputs } from '../../lib/outputs.js';

export async function collectPersonalOutputs(
  c: RequestContext,
  options: { q: string | undefined; limit: number },
): Promise<PersonalOutputList> {
  const convs = await repo.chat.listOwnConversationsWithAgent(c.db, requireUser(c).businessId, 50);
  const pages = await Promise.all(
    convs.map(async (conv) => ({
      conv,
      page: await listWorkspaceOutputs(c, { slug: conv.agentSlug, conversationId: conv.id, limit: 100 }).catch(
        (err: unknown) => {
          if (isAppError(err) && err.code === 'NOT_FOUND') return { items: [], nextCursor: null };
          throw err;
        },
      ),
    })),
  );
  const needle = options.q ? options.q.toLocaleLowerCase() : null;
  const items: PersonalOutputItem[] = pages.flatMap(({ conv, page }) =>
    page.items
      .filter((f) => needle === null || f.path.toLocaleLowerCase().includes(needle))
      .map(({ runId, path, size, mediaType: mimeType, createdAt }) => ({
        conversationId: conv.id,
        conversationTitle: conv.title || '未命名会话',
        agentId: conv.agentId,
        agentName: conv.agentName,
        runId,
        path,
        size,
        mimeType,
        createdAt,
      })),
  );
  items.sort((a, b) =>
    a.createdAt !== b.createdAt
      ? a.createdAt < b.createdAt
        ? 1
        : -1
      : `${a.conversationId}:${a.runId}:${a.path}`.localeCompare(`${b.conversationId}:${b.runId}:${b.path}`),
  );
  return {
    items: items.slice(0, options.limit),
    truncated: items.length > options.limit || pages.some((p) => p.page.nextCursor !== null),
  };
}
