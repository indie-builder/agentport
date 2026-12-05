import { createFileRoute } from '@tanstack/react-router';

import { governanceSearchSchema } from '../-search.js';
import { GovernancePage } from '../../pages/governance.js';

export const Route = createFileRoute('/_shell/governance')({
  validateSearch: governanceSearchSchema,
  component: GovernancePage,
});
