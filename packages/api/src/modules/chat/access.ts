import { NOT_FOUND_MESSAGES } from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import type { AccessResource, PermissionId } from '@agentport/shared';
import type { SQL } from 'bun';
import type { Logger } from 'pino';
import type { Config } from '../../config.js';
import type { RequestContext } from '../../http/context.js';
import { loadAuthorizedResource } from '../../http/route-helpers.js';

export type StartRunDependencies = {
  db: Database;
  client: SQL;
  config: Config;
  log: Logger;
  requestId: string;
  authorize: (
    permissionId: PermissionId,
    resource: AccessResource,
    notFoundMessage?: string,
  ) => Promise<void>;
};

export const CONVERSATION_MISSING = '会话不存在，可能已被删除；请从会话列表重新打开';
export const ATTACHMENT_MISSING_MESSAGE = '附件不存在，可能已被清理';
export const MESSAGE_NOT_IN_CONVERSATION_MESSAGE = '消息不属于该会话，可能已被删除；请刷新后重试';

function loadConversationFor(
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  message = CONVERSATION_MISSING,
) {
  return loadAuthorizedResource({
    context,
    load: () => repo.chat.getConversation(context.db, id),
    permissionId,
    resource: 'conversation',
    message,
    object: (c) => ({ objectId: c.id, createdBy: c.createdBy, privateContent: true }),
  });
}

export const loadReadableConversation = (context: RequestContext, id: string) =>
  loadConversationFor(context, id, 'conversations.read');

export const loadWritableConversation = (context: RequestContext, id: string) =>
  loadConversationFor(context, id, 'conversations.update');

export const loadOpenuiConversation = (
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
) => loadConversationFor(context, id, permissionId, NOT_FOUND_MESSAGES.conversation);
