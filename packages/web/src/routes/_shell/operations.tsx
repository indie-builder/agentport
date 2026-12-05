import { createFileRoute } from '@tanstack/react-router';

import { operationsSearchSchema } from '../-search.js';
import { OverviewPage } from '../../pages/overview.js';

export const Route = createFileRoute('/_shell/operations')({
  validateSearch: operationsSearchSchema,
  component: OverviewPage,
});
