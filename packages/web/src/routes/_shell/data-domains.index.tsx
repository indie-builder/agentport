import { createFileRoute } from '@tanstack/react-router';

import { dataDomainsSearchSchema } from '../-search.js';
import { DataDomainsPage } from '../../pages/data-domains/index.js';

export const Route = createFileRoute('/_shell/data-domains/')({
  validateSearch: dataDomainsSearchSchema,
  component: DataDomainsPage,
});
