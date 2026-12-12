import { createFileRoute } from '@tanstack/react-router';

import { dataDomainsSearchSchema } from '../-search.js';
import { dataDomainsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { DataDomainsPage } from '../../pages/data-domains/index.js';

export const Route = createFileRoute('/_shell/data-domains/')({
  validateSearch: dataDomainsSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['data_domains.read'], () => {
      void context.queryClient.prefetchInfiniteQuery(dataDomainsInfiniteQuery);
    });
  },
  component: DataDomainsPage,
});
