import { searchContract } from '@agentport/contract/search';
import { type Database, repo } from '@agentport/db';
import type {
  PermissionId,
  ResourceAccessFilter,
  ResourceKind,
  SearchItem,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { accessFilter, hasPermission, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { collectPersonalOutputs } from './outputs.js';

const os = implement(searchContract).$context<RequestContext>();

const RESOURCE_SEARCHERS: ReadonlyArray<{
  kind: 'knowledge' | 'server' | 'skill' | 'plugin';
  permissionId: PermissionId;
  resourceKind: ResourceKind;
  search: (
    db: Database,
    access: ResourceAccessFilter,
    q: string,
    limit: number,
  ) => Promise<Array<{ id: string; name: string; description: string }>>;
}> = [
  {
    kind: 'knowledge',
    permissionId: 'knowledge.read',
    resourceKind: 'knowledge_base',
    search: repo.search.searchKnowledgeBases,
  },
  {
    kind: 'server',
    permissionId: 'servers.read',
    resourceKind: 'server',
    search: repo.search.searchServers,
  },
  {
    kind: 'skill',
    permissionId: 'skills.read',
    resourceKind: 'skill',
    search: repo.search.searchSkills,
  },
  {
    kind: 'plugin',
    permissionId: 'plugins.read',
    resourceKind: 'plugin',
    search: repo.search.searchPlugins,
  },
];

async function agentItems(
  context: RequestContext,
  q: string,
  limit: number,
): Promise<SearchItem[]> {
  const rows = await repo.agents.listAgents(
    context.db,
    accessFilter(context, 'agents.read'),
    undefined,
    { q, limit, enabled: true },
  );
  return rows.map((row) => ({
    kind: 'agent',
    id: row.id,
    title: row.name,
    subtitle: row.tags.length === 0 ? row.role : `${row.role} · ${row.tags.join(' / ')}`,
  }));
}

async function conversationItems(
  context: RequestContext,
  q: string,
  limit: number,
): Promise<SearchItem[]> {
  const { items } = await repo.chat.searchConversations(context.db, {
    q,
    limit,
    access: accessFilter(context, 'conversations.read'),
  });
  return items.map((row) => ({
    kind: 'conversation',
    id: row.id,
    title: row.title || '未命名会话',
    subtitle: row.agentName,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export const searchRouter = os.router({
  search: os.search.handler(async ({ input, context }) => {
    context.responseHeaders.set('cache-control', 'no-store');
    const { q, limit } = input.query;
    const canReadConversations = hasPermission(context, 'conversations.read');
    const groups = await Promise.all([
      hasPermission(context, 'agents.read') ? agentItems(context, q, limit) : [],
      canReadConversations ? conversationItems(context, q, limit) : [],
      ...RESOURCE_SEARCHERS.map(async (entry): Promise<SearchItem[]> => {
        if (!hasPermission(context, entry.permissionId)) return [];
        const access = await resourceAccessFilter(
          context,
          entry.permissionId,
          entry.resourceKind,
          'read',
        );
        const rows = await entry.search(context.db, access, q, limit);
        return rows.map((row) => ({
          kind: entry.kind,
          id: row.id,
          title: row.name,
          subtitle: row.description,
        }));
      }),
      canReadConversations
        ? collectPersonalOutputs(context, { q, limit }).then((result) =>
            result.items.map(
              (item): SearchItem => ({
                kind: 'output',
                id: `${item.conversationId}:${item.runId}:${item.path}`,
                title: item.path.split('/').at(-1) ?? item.path,
                subtitle: item.conversationTitle,
                updatedAt: item.createdAt,
                conversationId: item.conversationId,
                agentId: item.agentId,
                runId: item.runId,
                path: item.path,
              }),
            ),
          )
        : [],
    ]);
    return { items: groups.flat() };
  }),
});
