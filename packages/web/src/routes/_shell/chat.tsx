import { createFileRoute } from '@tanstack/react-router';

import { chatSearchSchema } from '../-search.js';
import { ChatPage } from '../../pages/chat/index.js';

export const Route = createFileRoute('/_shell/chat')({
  validateSearch: chatSearchSchema,
  component: ChatPage,
});
