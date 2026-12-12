import { searchContract } from '@agentport/contract/search';
import { repo } from '@agentport/db';
import type { PermissionId, ResourceAccessFilter, ResourceKind, SearchItem } from '@agentport/shared';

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
              .listAgents(c.db, accessFilter(c, 'agents.read'), undefined, { q, limit, enabled: true })
              .then((rows) =>
                rows.map((r) => ({
                  kind: 'agent' as const,
                  id: r.id,
                  title: r.name,
                  subtitle: r.tags.length ? `${r.role} · ${r.tags.join(' / ')}` : r.role,
                })),
              )
          : [],
        canConv
          ? repo.chat
              .searchConversations(c.db, { q, limit, access: accessFilter(c, 'conversations.read') })
              .then(({ items }) =>
                items.map((r) => ({
                  kind: 'conversation' as const,
                  id: r.id,
                  title: r.title || '未命名会话',
                  subtitle: r.agentName,
                  updatedAt: r.updatedAt,
                })),
              )
          : [],
        ...RESOURCES.map(async ([perm, resKind, kind, fn]) => {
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
          ? collectPersonalOutputs(c, { q, limit }).then(({ items }) =>
              items.map(({ conversationId, conversationTitle, agentId, runId, path, createdAt }) => ({
                kind: 'output' as const,
                id: `${conversationId}:${runId}:${path}`,
                title: path.split('/').at(-1) ?? path,
                subtitle: conversationTitle,
                updatedAt: createdAt,
                conversationId,
                agentId,
                runId,
                path,
              })),
            )
          : [],
      ]);
      return { items: groups.flat() };
    },
  ),
});
