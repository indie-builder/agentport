import { createFileRoute } from '@tanstack/react-router';

import { knowledgeDetailSearchSchema } from '../-search.js';
import { KnowledgeDetailPage } from '../../pages/knowledge/detail/knowledge-detail-page.js';

export const Route = createFileRoute('/_shell/knowledge/$baseId')({
  validateSearch: knowledgeDetailSearchSchema,
  component: KnowledgeDetailPage,
});
