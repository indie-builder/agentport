import { createFileRoute } from '@tanstack/react-router';

import { securitySearchSchema } from '../-search.js';
import { SecurityPage } from '../../pages/security.js';

export const Route = createFileRoute('/_shell/security')({
  validateSearch: securitySearchSchema,
  component: SecurityPage,
});
