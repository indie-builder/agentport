import { createFileRoute } from '@tanstack/react-router';

import { pluginDetailSearchSchema } from '../-search.js';
import { pluginQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { PluginDetailPage } from '../../pages/plugins/plugin-detail.js';

export const Route = createFileRoute('/_shell/plugins/$pluginId')({
  validateSearch: pluginDetailSearchSchema,
  loader: ({ context, params }) => {
    prefetchWhenAuthed(context.queryClient, ['plugins.read'], () => {
      void context.queryClient.prefetchQuery({ ...pluginQuery(params.pluginId), staleTime: 'static' });
    });
  },
  component: PluginDetailPage,
});
