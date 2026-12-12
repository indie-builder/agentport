import { createFileRoute } from '@tanstack/react-router';

import { runtimeEnvironmentsSearchSchema } from '../-search.js';
import { runtimeEnvironmentsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { RuntimeEnvironmentsPage } from '../../pages/runtime-environments/index.js';

export const Route = createFileRoute('/_shell/runtime-environments/')({
  validateSearch: runtimeEnvironmentsSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['runtime_environments.read'], () => {
      void context.queryClient.prefetchInfiniteQuery(runtimeEnvironmentsInfiniteQuery);
    });
  },
  component: RuntimeEnvironmentsPage,
});
