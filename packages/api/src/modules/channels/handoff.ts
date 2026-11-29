import { channelsContract } from '@agentport/contract/channels';
import { fail, isAppError, writeChannelAttachments } from '@agentport/core';
import { newId, repo } from '@agentport/db';
import {
  ATTACHMENT_LIMITS,
  attachmentByteLimit,
  attachmentMimeForFilename,
  isActiveRunStatus,
  type MessageAttachment,
  type OutputFile,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { CHANNEL_NOT_FOUND_MESSAGE } from '../../http/errors.js';
import { listWorkspaceOutputs, readWorkspaceOutput } from '../../lib/outputs.js';
import { loadReadableConversation } from '../chat/access.js';
import {
  auditChannel,
  discardChannelAttachments,
  postChannelMessageSafe,
  publishAndWakeChannelMessage,
} from './result.js';

const SOURCE_RUN_MISSING = '来源运行不存在，可能已被删除';
const VIEWER_HANDOFF_FORBIDDEN = 'viewer 不能发起交接';
const HANDOFF_BODY_LIMIT = 32000;

const clip = (value: string, max: number) => {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
};

async function collectHandoffAttachments(
  context: RequestContext,
  channelId: string,
  messageId: string,
  sourceAgentSlug: string,
  sourceRun: { id: string; conversationId: string },
  items: OutputFile[],
): Promise<MessageAttachment[]> {
  const picked: OutputFile[] = [];
  let pickedBytes = 0;
  for (const file of items) {
    if (picked.length >= ATTACHMENT_LIMITS.count) break;
    const mime = attachmentMimeForFilename(file.path);
    if (mime === null || file.size === 0 || file.size > attachmentByteLimit(mime)) continue;
    if (pickedBytes + file.size > ATTACHMENT_LIMITS.totalBytes) continue;
    picked.push(file);
    pickedBytes += file.size;
  }
  const written: MessageAttachment[] = [];
  try {
    for (const file of picked) {
      try {
        const { data } = await readWorkspaceOutput(context, {
          slug: sourceAgentSlug,
          conversationId: sourceRun.conversationId,
          runId: sourceRun.id,
          path: file.path,
        });
        const [attachment] = await writeChannelAttachments({
          root: context.config.WORKSPACES_DIR,
          channelId,
          messageId,
          inputs: [
            {
              filename: file.path.split('/').at(-1) ?? file.path,
              dataBase64: data.toString('base64'),
            },
          ],
        });
        if (attachment !== undefined) written.push(attachment);
      } catch (err) {
        if (isAppError(err) && (err.code === 'NOT_FOUND' || err.code === 'INVALID_INPUT')) {
          context.log.warn({ err, path: file.path }, 'handoff output attachment skipped');
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (picked.length > 0) {
      await discardChannelAttachments(
        context,
        channelId,
        messageId,
        'channel handoff attachment cleanup failed',
      );
    }
    throw err;
  }
  return written;
}

const os = implement(channelsContract).$context<RequestContext>();
export const channelsHandoffRouter = {
  handoff: os.handoff.handler(async ({ input, context }) => {
    const businessId = requireUser(context).businessId;
    const { id } = input.params;
    const subject = { businessId };
    const detail = await repo.channels.getChannelDetail(context.db, subject, id);
    if ('kind' in detail) return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
    const role = detail.members.find((member) => member.businessId === businessId)?.role;
    if (role === undefined) return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
    if (role === 'viewer') return fail('FORBIDDEN', VIEWER_HANDOFF_FORBIDDEN);
    if (detail.channel.archivedAt !== null) return fail('CONFLICT', '频道已关闭，不能发起交接');
    const binding = detail.agentBindings.find((item) => item.agentId === input.body.targetAgentId);
    if (binding === undefined || binding.status !== 'active') {
      return fail('NOT_FOUND', '目标智能体不在频道内或已断开');
    }
    const targetAgent = await repo.agents.getAgent(context.db, input.body.targetAgentId);
    if (!targetAgent?.enabled) return fail('NOT_FOUND', '目标智能体不存在或已停用');
    const targetActiveRun = await repo.channelWakes.findActiveChannelRunForAgent(context.db, {
      channelId: id,
      agentId: targetAgent.id,
    });
    if (targetActiveRun !== null) {
      return fail('CONFLICT', '目标智能体正在运行，请等本轮结束后再交接');
    }
    const source = await repo.runs.getRunDetail(context.db, input.body.sourceRunId);
    if (!source) return fail('NOT_FOUND', SOURCE_RUN_MISSING);
    if (source.run.channelId !== null) {
      const access = await repo.channelControl.getChannelRunForMember(
        context.db,
        businessId,
        source.run.channelId,
        source.run.id,
      );
      if (!access) return fail('NOT_FOUND', SOURCE_RUN_MISSING);
    } else {
      await loadReadableConversation(context, source.run.conversationId);
    }
    if (isActiveRunStatus(source.run.status)) return fail('CONFLICT', '运行结束后才能交接');
    if (source.run.agentId === targetAgent.id) {
      return fail('INVALID_INPUT', '不能交接给来源智能体自身');
    }
    const sourceAgent = await repo.agents.getAgent(context.db, source.run.agentId);
    if (!sourceAgent) return fail('NOT_FOUND', '来源智能体不存在，可能已被删除');

    const triggerMessage =
      source.run.channelId !== null && source.run.channelTriggerMessageId !== null
        ? await repo.channels.getMessageForMember(
            context.db,
            businessId,
            source.run.channelId,
            source.run.channelTriggerMessageId,
          )
        : null;
    const firstUser =
      triggerMessage?.body || source.steps.find((step) => step.kind === 'user')?.text || '';
    const lastAssistant = [...source.steps]
      .reverse()
      .find((step) => step.kind === 'assistant')?.text;
    const outputs = await listWorkspaceOutputs(context, {
      slug: sourceAgent.slug,
      conversationId: source.run.conversationId,
      runId: source.run.id,
      limit: 20,
    });
    const messageId = newId('channelMessage');
    const written = await collectHandoffAttachments(
      context,
      id,
      messageId,
      sourceAgent.slug,
      source.run,
      outputs.items,
    );
    const body = clip(
      [
        `【运行交接】来自智能体「${sourceAgent.name}」的运行 ${source.run.id}。`,
        '',
        '原任务：',
        clip(firstUser, 500) || '（无记录）',
        '',
        '最近回复：',
        clip(lastAssistant ?? '', 2000) || '（无记录）',
        '',
        '成果引用：',
        ...(outputs.items.length === 0
          ? ['（本次运行没有成果文件）']
          : outputs.items.map((file) => `- ${file.path}`)),
        ...(input.body.note === undefined || input.body.note === ''
          ? []
          : ['', '备注：', input.body.note]),
        '',
        `请「${targetAgent.name}」基于以上上下文继续推进。`,
      ].join('\n'),
      HANDOFF_BODY_LIMIT,
    );
    const { duplicate, message } = await postChannelMessageSafe(context, {
      channelId: id,
      messageId,
      hasAttachments: written.length > 0,
      cleanupLabel: 'channel handoff attachment cleanup failed',
      post: () =>
        repo.channels.postMessage(context.db, subject, id, {
          id: messageId,
          body,
          mentions: [targetAgent.id],
          ...(written.length === 0 ? {} : { attachments: written }),
        }),
      errors: {
        not_found: CHANNEL_NOT_FOUND_MESSAGE,
        forbidden: VIEWER_HANDOFF_FORBIDDEN,
        invalid_mentions: '目标智能体不在频道内或状态异常',
        too_many_wakes: '一次最多唤醒一个目标智能体',
      },
    });
    if (duplicate) return fail('CONFLICT', '交接消息重复，请刷新后重试');
    await publishAndWakeChannelMessage(context, id, message);
    await auditChannel(context, {
      action: 'channel.handoff.created',
      target: message.id,
      input: {
        channelId: id,
        sourceRunId: source.run.id,
        targetAgentId: targetAgent.id,
        attachmentCount: written.length,
      },
    });
    return message;
  }),
};
