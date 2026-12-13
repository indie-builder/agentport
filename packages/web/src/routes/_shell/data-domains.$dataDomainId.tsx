import { createFileRoute } from '@tanstack/react-router';

import { dataDomainDetailSearchSchema } from '../-search.js';
import { dataDomainQuery, dataDomainVersionsQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { DataDomainDetailPage } from '../../pages/data-domains/data-domain-detail.js';

export const Route = createFileRoute('/_shell/data-domains/$dataDomainId')({
  validateSearch: dataDomainDetailSearchSchema,
  loader: ({ context, params }) => {
    prefetchWhenAuthed(context.queryClient, ['data_domains.read'], () => {
      void context.queryClient.prefetchQuery(dataDomainQuery(params.dataDomainId));
      void context.queryClient.prefetchQuery(dataDomainVersionsQuery(params.dataDomainId));
    });
  },
  component: DataDomainDetailPage,
});
