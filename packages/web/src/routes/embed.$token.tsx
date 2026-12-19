import { createFileRoute } from '@tanstack/react-router';

import { EmbedChatPage } from '../pages/embed/embed-chat-page.js';

export const Route = createFileRoute('/embed/$token')({
  component: EmbedChatPage,
});
