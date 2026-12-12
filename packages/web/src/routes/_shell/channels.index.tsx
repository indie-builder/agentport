import { createFileRoute } from '@tanstack/react-router';

import { channelsSearchSchema } from '../-search.js';
import { channelsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { ChannelsPage } from '../../pages/channels/index.js';

export const Route = createFileRoute('/_shell/channels/')({
  validateSearch: channelsSearchSchema,
  loader: ({ context }) => {
    prefetchWhenAuthed(context.queryClient, ['conversations.read'], () => {
      void context.queryClient.prefetchInfiniteQuery(channelsInfiniteQuery);
    });
  },
  component: ChannelsPage,
});
