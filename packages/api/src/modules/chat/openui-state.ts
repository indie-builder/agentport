import { chatContract } from '@agentport/contract/chat';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { OPENUI_STATE_MAX_BYTES, OPENUI_STATE_TOTAL_MAX_BYTES } from '@agentport/shared';
import { implement } from '@orpc/server';
import { actorOf, type RequestContext } from '../../http/context.js';
import { loadOpenuiConversation, MESSAGE_NOT_IN_CONVERSATION_MESSAGE } from './access.js';
import { requireOpenUiMessageBlock } from './openui-actions.js';

const os = implement(chatContract).$context<RequestContext>();
export const chatStateRouter = {
  saveOpenuiState: os.saveOpenuiState.handler(async ({ input, context }) => {
    const { conversationId, messageId } = input.params;
    const { blockKey, state } = input.body;
    await loadOpenuiConversation(context, conversationId, 'conversations.update');
    await requireOpenUiMessageBlock(context.db, conversationId, messageId, blockKey, {
      notOpenUi: '该消息不是生成式 UI，无法保存界面状态',
      subAgent: '子智能体的输出没有可保存的界面状态；请刷新后重试',
      missingContent: '该消息没有可保存的界面状态；请刷新后重试',
    });
    if (Buffer.byteLength(JSON.stringify(state), 'utf8') > OPENUI_STATE_MAX_BYTES) {
      return fail('PAYLOAD_TOO_LARGE', '生成式 UI 状态超过 64KB 上限，未保存');
    }
    const saved = await repo.openui.patchMessageUiState(
      context.db,
      conversationId,
      messageId,
      blockKey,
      state,
      OPENUI_STATE_TOTAL_MAX_BYTES,
    );
    if (saved === 'too_large') {
      return fail('PAYLOAD_TOO_LARGE', '生成式 UI 总状态超过 256KB 上限，未保存');
    }
    if (saved === 'not_found') return fail('NOT_FOUND', MESSAGE_NOT_IN_CONVERSATION_MESSAGE);
    await repo.audit.writeAudit(context.db, context.log, {
      actor: actorOf(context),
      action: 'openui.state.saved',
      target: messageId,
      input: { conversationId, blockKey },
      status: 'ok',
      requestId: context.requestId,
    });
    return { version: 1, blockKey };
  }),
};
