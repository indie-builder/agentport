import { createFileRoute } from '@tanstack/react-router';

import { agentsSearchShape, searchObj } from '../-search.js';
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
  component: AgentsPage,
});
