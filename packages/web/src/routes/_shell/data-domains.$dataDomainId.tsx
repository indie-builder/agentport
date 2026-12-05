import { createFileRoute } from '@tanstack/react-router';

import { dataDomainDetailSearchSchema } from '../-search.js';
import { DataDomainDetailPage } from '../../pages/data-domains/data-domain-detail.js';

export const Route = createFileRoute('/_shell/data-domains/$dataDomainId')({
  validateSearch: dataDomainDetailSearchSchema,
  component: DataDomainDetailPage,
});
