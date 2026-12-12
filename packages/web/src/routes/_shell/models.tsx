import { createFileRoute } from '@tanstack/react-router';

import { modelsSearchSchema } from '../-search.js';
import { modelProvidersQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { ModelsPage } from '../../pages/models.js';

export const Route = createFileRoute('/_shell/models')({
  validateSearch: modelsSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['models.read'], () => {
      void context.queryClient.prefetchQuery(modelProvidersQuery);
    });
  },
  component: ModelsPage,
});
