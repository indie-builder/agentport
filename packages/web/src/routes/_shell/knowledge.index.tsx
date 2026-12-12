import { createFileRoute } from '@tanstack/react-router';

import { knowledgeSearchSchema } from '../-search.js';
import { knowledgeBasePinsQuery, knowledgeBasesInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { KnowledgePage } from '../../pages/knowledge/index.js';

export const Route = createFileRoute('/_shell/knowledge/')({
  validateSearch: knowledgeSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['knowledge.read'], () => {
      void context.queryClient.prefetchInfiniteQuery(knowledgeBasesInfiniteQuery);
      void context.queryClient.prefetchQuery(knowledgeBasePinsQuery);
    });
  },
  component: KnowledgePage,
});
