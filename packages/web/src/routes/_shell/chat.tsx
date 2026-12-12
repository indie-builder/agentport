import { createFileRoute } from '@tanstack/react-router';

import { chatSearchSchema } from '../-search.js';
import { agentsQuery, conversationInfiniteQuery, conversationsInfiniteQuery } from '../../lib/queries/preload.js';
import { prefetchWhenAuthed } from '../../lib/queries/session.js';
import { ChatPage } from '../../pages/chat/index.js';

export const Route = createFileRoute('/_shell/chat')({
  validateSearch: chatSearchSchema,
  loaderDeps: ({ search }) => ({ agent: search.agent, conversation: search.conversation }),
  loader: ({ context, deps }) => {
    prefetchWhenAuthed(context.queryClient, ['conversations.read'], () => {
      void context.queryClient.prefetchQuery(agentsQuery);
      if (deps.agent) void context.queryClient.prefetchInfiniteQuery(conversationsInfiniteQuery(deps.agent));
      if (deps.conversation)
        void context.queryClient.prefetchInfiniteQuery(conversationInfiniteQuery(deps.conversation));
    });
  },
  component: ChatPage,
});
