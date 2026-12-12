import { createFileRoute } from '@tanstack/react-router';

import { agentsSearchShape, searchObj } from '../-search.js';
import { agentsBrowseInfiniteQuery, agentTagsQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { AgentsPage } from '../../pages/agents/agents-page.js';

const agentsSearchSchema = searchObj({
  ...agentsSearchShape,
  tag: (v) => (typeof v === 'string' ? v : undefined),
  favorite: (v): '1' | undefined => (v === '1' ? '1' : undefined),
  lifecycle: (v): 'active' | 'archived' | 'deleted' | undefined =>
    v === 'active' || v === 'archived' || v === 'deleted' ? v : undefined,
  order: (v): 'recent' | undefined => (v === 'recent' ? 'recent' : undefined),
});

export const Route = createFileRoute('/_shell/agents/')({
  validateSearch: agentsSearchSchema,
  loaderDeps: ({ search }) => ({
    q: search.q,
    lifecycle: search.lifecycle,
    tag: search.tag,
    favorite: search.favorite,
    order: search.order,
    sort: search.sort,
  }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['agents.read'], () => {
      const query = deps.q?.trim() ?? '';
      const sort = deps.order === 'recent' ? 'recent' : (deps.sort ?? 'newest');
      void context.queryClient.prefetchInfiniteQuery(
        agentsBrowseInfiniteQuery({
          status: deps.lifecycle ?? 'active',
          ...(query ? { q: query } : {}),
          ...(deps.tag ? { tag: deps.tag } : {}),
          ...(deps.favorite === '1' ? { favorite: 'true' as const } : {}),
          ...(sort === 'name' || sort === 'recent' ? { sort } : {}),
        }),
      );
      void context.queryClient.prefetchQuery(agentTagsQuery);
    });
  },
  component: AgentsPage,
});
