import { createFileRoute } from '@tanstack/react-router';

import { pluginsSearchSchema } from '../-search.js';
import { pluginsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { PluginsPage } from '../../pages/plugins/index.js';

export const Route = createFileRoute('/_shell/plugins/')({
  validateSearch: pluginsSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['plugins.read'], () => {
      void context.queryClient.prefetchInfiniteQuery(pluginsInfiniteQuery);
    });
  },
  component: PluginsPage,
});
