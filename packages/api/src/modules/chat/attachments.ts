import { rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import {
  conversationInputsDir,
  type decodeAttachmentInput,
  displayAttachmentFilename,
  fail,
  notFound,
  readConversationAttachment,
  writeConversationAttachments,
} from '@agentport/core';
import { newId, repo } from '@agentport/db';
import {
  attachmentExtension,
  type ChatRequest,
  CONVERSATION_NOT_IN_AGENT_MESSAGE,
  type MessageAttachment,
} from '@agentport/shared';
import type { Hono } from 'hono';
import { z } from 'zod';
import { attachmentResponse } from '../../http/attachment.js';
import type { HttpEnv } from '../../http/context.js';
import { parseRequest, requestContext } from '../../http/context.js';
import { isAppError } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import {
  ATTACHMENT_MISSING_MESSAGE,
  loadReadableConversation,
  type StartRunDependencies,
} from './access.js';
import { deleteCreatedConversation } from './conversation-deletion.js';

function attachmentConversationTitle(message: string, attachments: Array<{ filename: string }>) {
  if (message.trim().length > 0) return message.slice(0, 80);
  const filename = displayAttachmentFilename(attachments[0]?.filename ?? '');
  return filename.length > 0 ? filename.slice(0, 80) : '附件';
}

export async function removeWrittenAttachments(input: {
  root: string;
  slug: string;
  conversationId: string;
  attachments: MessageAttachment[];
}): Promise<void> {
  const dir = resolve(conversationInputsDir(input));
  await Promise.all(
    input.attachments.map((attachment) => {
      const file = resolve(dir, `${attachment.id}${attachmentExtension(attachment.mimeType)}`);
      return file.startsWith(`${dir}${sep}`) ? rm(file, { force: true }) : Promise.resolve();
    }),
  );
}

export async function prepareConversationAttachments(
  deps: StartRunDependencies,
  businessId: string,
  input: {
    agentId: string;
    conversationId: string | undefined;
    messageText: string;
    attachments: NonNullable<ChatRequest['attachments']>;
    finalAttachments: ReturnType<typeof decodeAttachmentInput>[];
  },
) {
  let createdConversationId: string | undefined;
  let conversationId = input.conversationId;
  if (conversationId === undefined) {
    createdConversationId = newId('conversation');
    await repo.chat.createConversation(deps.db, {
      id: createdConversationId,
      agentId: input.agentId,
      title: attachmentConversationTitle(input.messageText, input.attachments),
      subject: { kind: 'user', businessId },
    });
    conversationId = createdConversationId;
  } else {
    const conversation = await repo.chat.getConversation(deps.db, conversationId);
    if (!conversation || conversation.agentId !== input.agentId) {
      notFound('conversation', CONVERSATION_NOT_IN_AGENT_MESSAGE);
    }
  }
  const cleanupConversation = async () => {
    if (createdConversationId !== undefined) {
      await deleteCreatedConversation(deps, createdConversationId, businessId).catch(
        () => undefined,
      );
    }
  };
  const agentSlug = await repo.agents.findAgentSlug(deps.db, input.agentId);
  if (agentSlug === null) {
    await cleanupConversation();
    notFound('agent');
  }
  try {
    const writtenAttachments = await writeConversationAttachments({
      root: deps.config.WORKSPACES_DIR,
      slug: agentSlug,
      conversationId,
      attachments: input.finalAttachments,
    });
    return { createdConversationId, conversationId, agentSlug, writtenAttachments };
  } catch (err) {
    await cleanupConversation();
    throw err;
  }
}

export function registerChatAttachmentsHttp(app: Hono<HttpEnv>): void {
  app.get(
    '/api/conversations/:id/attachments/:attachmentId/download',
    access({ kind: 'permission', permissionId: 'conversations.read' }),
    async (c) => {
      const context = requestContext(c);
      const { params } = parseRequest(
        c,
        z.object({ params: z.object({ id: z.string().min(1), attachmentId: z.string().min(1) }) }),
      );
      const conversation = await loadReadableConversation(context, params.id);
      const attachment = await repo.chat.findConversationAttachment(
        context.db,
        conversation.id,
        params.attachmentId,
      );
      const slug = attachment
        ? await repo.agents.findAgentSlug(context.db, conversation.agentId)
        : null;
      if (!attachment || slug === null) return fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
      try {
        const file = await readConversationAttachment({
          root: context.config.WORKSPACES_DIR,
          slug,
          conversationId: conversation.id,
          attachment,
        });
        return attachmentResponse(new Uint8Array(file.data), file.filename, file.mimeType);
      } catch (err) {
        if (isAppError(err) && err.code === 'NOT_FOUND') {
          return fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
        }
        throw err;
      }
    },
  );
}
