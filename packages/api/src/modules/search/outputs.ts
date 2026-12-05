import { isAppError } from '@agentport/core';
import { repo } from '@agentport/db';
import type { PersonalOutputItem, PersonalOutputList } from '@agentport/shared';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { listWorkspaceOutputs } from '../../lib/outputs.js';

export async function collectPersonalOutputs(
  context: RequestContext,
  options: { q: string | undefined; limit: number },
): Promise<PersonalOutputList> {
  const conversations = await repo.chat.listOwnConversationsWithAgent(
    context.db,
    requireUser(context).businessId,
    50,
  );
  const pages = await Promise.all(
    conversations.map(async (conversation) => ({
      conversation,
      page: await listWorkspaceOutputs(context, {
        slug: conversation.agentSlug,
        conversationId: conversation.id,
        limit: 100,
      }).catch((err: unknown) => {
        if (isAppError(err) && err.code === 'NOT_FOUND') return { items: [], nextCursor: null };
        throw err;
      }),
    })),
  );
  const needle = options.q ? options.q.toLocaleLowerCase() : null;
  const items: PersonalOutputItem[] = pages.flatMap(({ conversation, page }) =>
    page.items
      .filter((f) => needle === null || f.path.toLocaleLowerCase().includes(needle))
      .map((f) => ({
        conversationId: conversation.id,
        conversationTitle: conversation.title || '未命名会话',
        agentId: conversation.agentId,
        agentName: conversation.agentName,
        runId: f.runId,
        path: f.path,
        size: f.size,
        mimeType: f.mediaType,
        createdAt: f.createdAt,
      })),
  );
  items.sort((a, b) =>
    a.createdAt !== b.createdAt
      ? a.createdAt < b.createdAt
        ? 1
        : -1
      : `${a.conversationId}:${a.runId}:${a.path}`.localeCompare(
          `${b.conversationId}:${b.runId}:${b.path}`,
        ),
  );
  return {
    items: items.slice(0, options.limit),
    truncated: items.length > options.limit || pages.some(({ page }) => page.nextCursor !== null),
  };
}
