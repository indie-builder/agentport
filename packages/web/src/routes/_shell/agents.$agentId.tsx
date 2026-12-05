import { createFileRoute } from '@tanstack/react-router';

import { agentDetailSearchSchema } from '../-search.js';
import { AgentDetailPage } from '../../pages/agents/agent-detail-page.js';

export const Route = createFileRoute('/_shell/agents/$agentId')({
  validateSearch: agentDetailSearchSchema,
  component: AgentDetailPage,
});
