import { createFileRoute } from '@tanstack/react-router';

import { searchObj } from '../-search.js';
import { searchQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { SearchPage } from '../../pages/search.js';

const searchPageSchema = searchObj({
  q: (v) => (typeof v === 'string' ? v : undefined),
});

export const Route = createFileRoute('/_shell/search')({
  validateSearch: searchPageSchema,
  loaderDeps: ({ search }) => ({ q: search.q?.trim() ?? '' }),
  loader: ({ context, deps }) => {
    if (!deps.q) return;
    prefetchWhenAuthed(context.queryClient, [], () => {
      void context.queryClient.prefetchQuery(searchQuery(deps.q, 20));
    });
  },
  component: SearchPage,
});
