import { createFileRoute } from '@tanstack/react-router';

import { auditSearchSchema } from '../-search.js';
import { AuditPage } from '../../pages/audit.js';

export const Route = createFileRoute('/_shell/audit')({
  validateSearch: auditSearchSchema,
  component: AuditPage,
});
