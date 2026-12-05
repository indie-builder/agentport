import { createFileRoute } from '@tanstack/react-router';

import { integrationsSearchSchema } from '../-search.js';
import { IntegrationsPage } from '../../pages/integrations.js';

export const Route = createFileRoute('/_shell/integrations')({
  validateSearch: integrationsSearchSchema,
  component: IntegrationsPage,
});
