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
import { collectPersonalOutputs } from '../../lib/outputs.js';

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

export const searchRouter = os.router({
  search: os.search.handler(
    async ({
      input: {
        query: { q, limit },
      },
      context,
    }) => {
      context.responseHeaders.set('cache-control', 'no-store');
      const canReadConversations = hasPermission(context, 'conversations.read');
      const groups = await Promise.all([
        hasPermission(context, 'agents.read')
          ? repo.agents
              .listAgents(context.db, accessFilter(context, 'agents.read'), undefined, {
                q,
                limit,
                enabled: true,
              })
              .then((rows) =>
                rows.map(
                  (r): SearchItem => ({
                    kind: 'agent',
                    id: r.id,
                    title: r.name,
                    subtitle: r.tags.length === 0 ? r.role : `${r.role} · ${r.tags.join(' / ')}`,
                  }),
                ),
              )
          : [],
        canReadConversations
          ? repo.chat
              .searchConversations(context.db, {
                q,
                limit,
                access: accessFilter(context, 'conversations.read'),
              })
              .then((res) =>
                (res?.items ?? []).map(
                  (r): SearchItem => ({
                    kind: 'conversation',
                    id: r.id,
                    title: r.title || '未命名会话',
                    subtitle: r.agentName,
                    updatedAt: r.updatedAt.toISOString(),
                  }),
                ),
              )
          : [],
        ...RESOURCE_SEARCHERS.map(async (entry): Promise<SearchItem[]> => {
          if (!hasPermission(context, entry.permissionId)) return [];
          const access = await resourceAccessFilter(
            context,
            entry.permissionId,
            entry.resourceKind,
            'read',
          );
          return (await entry.search(context.db, access, q, limit)).map((r) => ({
            kind: entry.kind,
            id: r.id,
            title: r.name,
            subtitle: r.description,
          }));
        }),
        canReadConversations
          ? collectPersonalOutputs(context, { q, limit }).then((res) =>
              res.items.map(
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
    },
  ),
});
