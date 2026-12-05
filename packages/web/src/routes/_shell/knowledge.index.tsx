import { createFileRoute } from '@tanstack/react-router';

import { knowledgeSearchSchema } from '../-search.js';
import { KnowledgePage } from '../../pages/knowledge/index.js';

export const Route = createFileRoute('/_shell/knowledge/')({
  validateSearch: knowledgeSearchSchema,
  component: KnowledgePage,
});
