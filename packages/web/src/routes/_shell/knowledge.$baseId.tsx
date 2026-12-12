import { createFileRoute } from '@tanstack/react-router';

import { knowledgeDetailSearchSchema } from '../-search.js';
import { knowledgeBaseQuery, knowledgeFoldersQuery, knowledgeTagsQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { KnowledgeDetailPage } from '../../pages/knowledge/detail/knowledge-detail-page.js';

export const Route = createFileRoute('/_shell/knowledge/$baseId')({
  validateSearch: knowledgeDetailSearchSchema,
  loaderDeps: ({ search }) => ({ panel: search.panel }),
  loader: ({ context, params, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['knowledge.read'], () => {
      void context.queryClient.prefetchQuery(knowledgeBaseQuery(params.baseId));
      if (!deps.panel || deps.panel === 'documents') {
        void context.queryClient.prefetchQuery(knowledgeFoldersQuery(params.baseId));
        void context.queryClient.prefetchQuery(knowledgeTagsQuery(params.baseId));
      }
    });
  },
  component: KnowledgeDetailPage,
});
