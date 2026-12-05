import { createFileRoute } from '@tanstack/react-router';

import { notificationsSearchSchema } from '../-search.js';
import { NotificationsPage } from '../../pages/notifications.js';

export const Route = createFileRoute('/_shell/notifications')({
  validateSearch: notificationsSearchSchema,
  component: NotificationsPage,
});
