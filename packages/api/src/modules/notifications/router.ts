import { notificationsContract } from '@agentport/contract/notifications';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';

import { requireUser } from '../../http/access.js';
import { routerFor } from '../../http/orpc.js';
import { cursorOption, mapPage } from '../../http/pagination.js';
import { omitIso } from '../../lib/iso.js';

const os = routerFor(notificationsContract);
const ntf = repo.notifications;
const unread = async (c: Parameters<typeof requireUser>[0], biz = requireUser(c).businessId) => ({
  unreadCount: await ntf.unreadCount(c.db, biz),
});

export const notificationsRouter = os.router({
  list: os.list.handler(async ({ input: { query: q }, context: c }) => {
    const biz = requireUser(c).businessId;
    const page = mapPage(
      await ntf.listNotifications(c.db, {
        businessId: biz,
        unreadOnly: q.unreadOnly,
        ...cursorOption(q.cursor),
        limit: q.limit,
      }),
      (r) => omitIso(r, ['businessId', 'sourceId']),
    );
    return { ...page, ...(await unread(c, biz)) };
  }),
  unreadCount: os.unreadCount.handler(({ context: c }) => unread(c)),
  markRead: os.markRead.handler(async ({ input: { params }, context: c }) => {
    const biz = requireUser(c).businessId;
    if (!(await ntf.markRead(c.db, biz, params.id))) fail('NOT_FOUND', '通知不存在或不属于你');
    return unread(c, biz);
  }),
  markAllRead: os.markAllRead.handler(async ({ context: c }) => {
    const biz = requireUser(c).businessId;
    await ntf.markAllRead(c.db, biz);
    return unread(c, biz);
  }),
});
