import * as s from '@agentport/shared';
import { authed, emptyInput, scope } from './base.js';

const notif = scope({ prefix: '/notifications' }).access(authed);

export const notificationsContract = {
  list: notif.get('', s.notificationListSchema, { query: s.notificationListQuerySchema }),
  unreadCount: notif.get('/unread-count', s.notificationUnreadCountSchema, { input: emptyInput }),
  markRead: notif.post('/{id}/read', s.notificationUnreadCountSchema, { params: s.idParams }),
  markAllRead: notif.post('/read-all', s.notificationUnreadCountSchema, { input: emptyInput }),
};
