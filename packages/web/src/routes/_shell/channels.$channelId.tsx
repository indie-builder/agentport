import { createFileRoute } from '@tanstack/react-router';

import {
  channelApprovalsQuery,
  channelDetailQuery,
  channelMessagesQuery,
  channelRunsQuery,
} from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { ChannelPage } from '../../pages/channels/channel.js';

function ChannelRoute() {
  const { channelId } = Route.useParams();
  return <ChannelPage channelId={channelId} />;
}

export const Route = createFileRoute('/_shell/channels/$channelId')({
  loader: ({ context, params }) => {
    prefetchWhenAuthed(context.queryClient, ['conversations.read'], () => {
      void context.queryClient.prefetchQuery(channelDetailQuery(params.channelId));
      void context.queryClient.prefetchQuery(channelMessagesQuery(params.channelId, context.queryClient));
      void context.queryClient.prefetchQuery(channelRunsQuery(params.channelId));
      void context.queryClient.prefetchQuery(channelApprovalsQuery(params.channelId));
    });
  },
  component: ChannelRoute,
});
