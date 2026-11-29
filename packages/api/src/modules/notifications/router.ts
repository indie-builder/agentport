import { notificationsContract } from '@agentport/contract/notifications';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { implement } from '@orpc/server';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';

const notificationsRepo = repo.notifications;
const os = implement(notificationsContract).$context<RequestContext>();

export const notificationsRouter = os.router({
  list: os.list.handler(async ({ input, context }) => {
    const businessId = requireUser(context).businessId;
    const page = mapCursorPage(
      await notificationsRepo.listNotifications(context.db, {
        businessId,
        unreadOnly: input.query.unreadOnly,
        ...cursorOption(input.query.cursor),
        limit: input.query.limit,
      }),
      serializeDates,
    );
    const unreadCount = await notificationsRepo.unreadCount(context.db, businessId);
    return { ...page, unreadCount };
  }),
  unreadCount: os.unreadCount.handler(async ({ context }) => {
    const businessId = requireUser(context).businessId;
    return { unreadCount: await notificationsRepo.unreadCount(context.db, businessId) };
  }),
  markRead: os.markRead.handler(async ({ input, context }) => {
    const businessId = requireUser(context).businessId;
    const read = await notificationsRepo.markRead(context.db, businessId, input.params.id);
    if (!read) fail('NOT_FOUND', '通知不存在或不属于你');
    return { unreadCount: await notificationsRepo.unreadCount(context.db, businessId) };
  }),
  markAllRead: os.markAllRead.handler(async ({ context }) => {
    const businessId = requireUser(context).businessId;
    await notificationsRepo.markAllRead(context.db, businessId);
    return { unreadCount: await notificationsRepo.unreadCount(context.db, businessId) };
  }),
});
