import { createFileRoute } from '@tanstack/react-router';

import { runtimeEnvironmentDetailSearchSchema } from '../-search.js';
import { runtimeEnvironmentQuery, runtimeEnvironmentVersionsQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { RuntimeEnvironmentDetailPage } from '../../pages/runtime-environments/runtime-environment-detail.js';

export const Route = createFileRoute('/_shell/runtime-environments/$environmentId')({
  validateSearch: runtimeEnvironmentDetailSearchSchema,
  loader: ({ context, params }) => {
    prefetchWhenAuthed(context.queryClient, ['runtime_environments.read'], () => {
      void context.queryClient.prefetchQuery(runtimeEnvironmentQuery(params.environmentId));
      void context.queryClient.prefetchQuery(runtimeEnvironmentVersionsQuery(params.environmentId));
    });
  },
  component: RuntimeEnvironmentDetailPage,
});
