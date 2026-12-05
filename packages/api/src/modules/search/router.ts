import { searchContract } from '@agentport/contract/search';
import { repo } from '@agentport/db';
import type {
  PermissionId,
  ResourceAccessFilter,
  ResourceKind,
  SearchItem,
} from '@agentport/shared';
import { accessFilter, hasPermission, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { routerFor } from '../../http/orpc.js';
import { collectPersonalOutputs } from './outputs.js';

const os = routerFor(searchContract);
type SimpleKind = Extract<SearchItem['kind'], 'knowledge' | 'server' | 'skill' | 'plugin'>;
type SearchFn = (
  db: RequestContext['db'],
  access: ResourceAccessFilter,
  q: string,
  limit: number,
) => Promise<Array<{ id: string; name: string; description: string }>>;

const RESOURCES: ReadonlyArray<[PermissionId, ResourceKind, SimpleKind, SearchFn]> = [
  ['knowledge.read', 'knowledge_base', 'knowledge', repo.servers.searchKnowledgeBases],
  ['servers.read', 'server', 'server', repo.servers.searchServers],
  ['skills.read', 'skill', 'skill', repo.servers.searchSkills],
  ['plugins.read', 'plugin', 'plugin', repo.servers.searchPlugins],
];

export const searchRouter = os.router({
  search: os.search.handler(
    async ({
      input: {
        query: { q, limit },
      },
      context: c,
    }) => {
      c.responseHeaders.set('cache-control', 'no-store');
      const canConv = hasPermission(c, 'conversations.read');
      const groups = await Promise.all([
        hasPermission(c, 'agents.read')
          ? repo.agents
              .listAgents(c.db, accessFilter(c, 'agents.read'), undefined, {
                q,
                limit,
                enabled: true,
              })
              .then((rows): SearchItem[] =>
                rows.map((r) => ({
                  kind: 'agent',
                  id: r.id,
                  title: r.name,
                  subtitle: r.tags.length === 0 ? r.role : `${r.role} · ${r.tags.join(' / ')}`,
                })),
              )
          : [],
        canConv
          ? repo.chat
              .searchConversations(c.db, {
                q,
                limit,
                access: accessFilter(c, 'conversations.read'),
              })
              .then(({ items }): SearchItem[] =>
                items.map((r) => ({
                  kind: 'conversation',
                  id: r.id,
                  title: r.title || '未命名会话',
                  subtitle: r.agentName,
                  updatedAt: r.updatedAt.toISOString(),
                })),
              )
          : [],
        ...RESOURCES.map(async ([perm, resKind, kind, fn]): Promise<SearchItem[]> => {
          if (!hasPermission(c, perm)) return [];
          const access = await resourceAccessFilter(c, perm, resKind, 'read');
          return (await fn(c.db, access, q, limit)).map((r) => ({
            kind,
            id: r.id,
            title: r.name,
            subtitle: r.description,
          }));
        }),
        canConv
          ? collectPersonalOutputs(c, { q, limit }).then(({ items }): SearchItem[] =>
              items.map((x) => ({
                kind: 'output',
                id: `${x.conversationId}:${x.runId}:${x.path}`,
                title: x.path.split('/').at(-1) ?? x.path,
                subtitle: x.conversationTitle,
                updatedAt: x.createdAt,
                conversationId: x.conversationId,
                agentId: x.agentId,
                runId: x.runId,
                path: x.path,
              })),
            )
          : [],
      ]);
      return { items: groups.flat() };
    },
  ),
});
