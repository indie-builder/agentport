import { channelsContract } from '@agentport/contract/channels';
import { ACCOUNT_NOT_FOUND_MESSAGE, fail, writeChannelAttachments } from '@agentport/core';
import { idSuffix, newId, repo } from '@agentport/db';
import {
  CHANNEL_MAX_WAKE_AGENTS,
  type ChannelDetail,
  type ChannelListItem,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { CHANNEL_MEMBER_MISSING_MESSAGE, CHANNEL_NOT_FOUND_MESSAGE } from '../../http/errors.js';
import { cursorOption } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { auditChannelRead, channelSubject } from './access.js';
import { channelsApprovalsRouter } from './approvals.js';
import { cancelRunBatch, channelsControlRouter } from './control.js';
import { channelsHandoffRouter } from './handoff.js';
import {
  auditChannel,
  postChannelMessageSafe,
  publishAndWakeChannelMessage,
  unwrapChannelResult,
} from './result.js';
import { channelsRunsRouter } from './runs.js';

const AGENT_BINDING_FORBIDDEN = '当前频道角色无权管理智能体绑定';
const AGENT_BINDING_MISSING = '智能体绑定不存在';
const AGENT_USE_MISSING = '智能体不存在，可能已被删除';
const MEMBER_FORBIDDEN = '当前频道角色无权管理成员';
const MEMBER_MISSING = '成员不存在';
const VIEWER_SPEAK_FORBIDDEN = 'viewer 不能发言';

const channelRepo = repo.channels;

const toListItem = (row: repo.channels.ChannelListItemRow): ChannelListItem => ({
  ...serializeDates(row),
  lastMessage: row.lastMessage === null ? null : serializeDates(row.lastMessage),
});

const toDetail = (detail: repo.channels.ChannelDetail): ChannelDetail => ({
  ...serializeDates(detail.channel),
  members: detail.members.map(serializeDates),
  agentBindings: detail.agentBindings.map(serializeDates),
});

async function requireAgentManageAccess(context: RequestContext, channelId: string) {
  unwrapChannelResult(
    await channelRepo.getChannelManageAccess(context.db, channelSubject(context), channelId),
    { not_found: CHANNEL_NOT_FOUND_MESSAGE, forbidden: AGENT_BINDING_FORBIDDEN },
  );
}

async function cancelRemovedRuns(
  context: RequestContext,
  channelId: string,
  runs: repo.channelControl.ControlRun[],
  warnMessage: string,
) {
  const cancel = await cancelRunBatch(context, channelId, runs);
  if (cancel.failedRunIds.length > 0) {
    context.log.warn({ channelId, failedRunIds: cancel.failedRunIds }, warnMessage);
  }
  return cancel.cancelled;
}

const os = implement(channelsContract).$context<RequestContext>();
const channelsMainRouter = {
  list: os.list.handler(async ({ input, context }) => {
    const page = mapCursorPage(
      await channelRepo.listChannels(context.db, channelSubject(context), {
        ...cursorOption(input.query.cursor),
        limit: input.query.limit,
      }),
      toListItem,
    );
    await Promise.all(page.items.map((channel) => auditChannelRead(context, channel)));
    return page;
  }),
  create: os.create.handler(async ({ input, context }) => {
    const channel = await channelRepo.createChannel(context.db, {
      id: newId('channel'),
      name: input.body.name,
      description: input.body.description ?? null,
      createdBy: requireUser(context).businessId,
    });
    await auditChannel(context, {
      action: 'channel.created',
      target: channel.id,
      input: { name: channel.name, description: channel.description },
    });
    return serializeDates(channel);
  }),
  detail: os.detail.handler(async ({ input, context }) => {
    const result = await channelRepo.getChannelDetail(
      context.db,
      channelSubject(context),
      input.params.id,
    );
    if ('kind' in result) return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
    await auditChannelRead(context, result.channel);
    return toDetail(result);
  }),
  update: os.update.handler(async ({ input, context }) => {
    const { channel } = unwrapChannelResult(
      await channelRepo.updateChannel(
        context.db,
        channelSubject(context),
        input.params.id,
        input.body,
      ),
      { not_found: CHANNEL_NOT_FOUND_MESSAGE, forbidden: '当前频道角色无权管理该频道' },
    );
    await auditChannel(context, {
      action: 'channel.updated',
      target: channel.id,
      input: input.body,
    });
    return serializeDates(channel);
  }),
  addMember: os.addMember.handler(async ({ input, context }) => {
    const { member } = unwrapChannelResult(
      await channelRepo.addMember(context.db, channelSubject(context), input.params.id, input.body),
      {
        not_found: (r) =>
          r.target === 'account' ? ACCOUNT_NOT_FOUND_MESSAGE : CHANNEL_NOT_FOUND_MESSAGE,
        forbidden: (r) =>
          r.reason === 'account_disabled'
            ? (['CONFLICT', '账户已停用'] as const)
            : r.reason === 'owner_only'
              ? '仅频道 owner 可以授予 owner'
              : MEMBER_FORBIDDEN,
        conflict: '该账户已是频道成员',
      },
    );
    await auditChannel(context, {
      action: 'channel.member.added',
      target: input.params.id,
      subjectBusinessId: member.businessId,
      input: { role: input.body.role },
    });
    return serializeDates(member);
  }),
  updateMember: os.updateMember.handler(async ({ input, context }) => {
    const { member } = unwrapChannelResult(
      await channelRepo.updateMemberRole(
        context.db,
        channelSubject(context),
        input.params.id,
        input.params.businessId,
        input.body.role,
      ),
      {
        not_found: (r) => (r.target === 'member' ? MEMBER_MISSING : CHANNEL_NOT_FOUND_MESSAGE),
        forbidden: (r) =>
          r.reason === 'owner_only' ? '仅频道 owner 可以授予或修改 owner' : MEMBER_FORBIDDEN,
        conflict: '最后一个 owner 不能降级',
      },
    );
    await auditChannel(context, {
      action: 'channel.member.role_updated',
      target: input.params.id,
      subjectBusinessId: member.businessId,
      input: { role: input.body.role },
    });
    return serializeDates(member);
  }),
  removeMember: os.removeMember.handler(async ({ input, context }) => {
    const { runs } = unwrapChannelResult(
      await channelRepo.removeMember(
        context.db,
        channelSubject(context),
        input.params.id,
        input.params.businessId,
      ),
      {
        not_found: (r) => (r.target === 'member' ? MEMBER_MISSING : CHANNEL_NOT_FOUND_MESSAGE),
        forbidden: (r) =>
          r.reason === 'owner_only' ? '仅频道 owner 可以移除 owner' : MEMBER_FORBIDDEN,
        conflict: '最后一个 owner 不能移除',
      },
    );
    const cancelledRuns = await cancelRemovedRuns(
      context,
      input.params.id,
      runs,
      'channel member removal left runs uncancelled',
    );
    await auditChannel(context, {
      action: 'channel.member.removed',
      target: input.params.id,
      subjectBusinessId: input.params.businessId,
      input: { cancelledRuns },
    });
    return undefined;
  }),
  addAgent: os.addAgent.handler(async ({ input, context }) => {
    const { agentId, autoWakeOnAll } = input.body;
    await requireAgentManageAccess(context, input.params.id);
    await authorizeObject(context, 'agents.use', { agentId }, AGENT_USE_MISSING);
    const { binding } = unwrapChannelResult(
      await channelRepo.addAgentBinding(context.db, channelSubject(context), input.params.id, {
        agentId,
        autoWakeOnAll,
      }),
      {
        not_found: (r) => (r.target === 'agent' ? AGENT_USE_MISSING : CHANNEL_NOT_FOUND_MESSAGE),
        forbidden: AGENT_BINDING_FORBIDDEN,
        conflict: '该智能体已绑定此频道',
      },
    );
    await auditChannel(context, {
      action: 'channel.agent.bound',
      target: input.params.id,
      input: { agentId, autoWakeOnAll },
    });
    return serializeDates(binding);
  }),
  updateAgent: os.updateAgent.handler(async ({ input, context }) => {
    await requireAgentManageAccess(context, input.params.id);
    const { binding } = unwrapChannelResult(
      await channelRepo.updateAgentBinding(
        context.db,
        channelSubject(context),
        input.params.id,
        input.params.agentId,
        { autoWakeOnAll: input.body.autoWakeOnAll },
      ),
      {
        not_found: (r) =>
          r.target === 'agent' ? AGENT_BINDING_MISSING : CHANNEL_NOT_FOUND_MESSAGE,
        forbidden: AGENT_BINDING_FORBIDDEN,
      },
    );
    await auditChannel(context, {
      action: 'channel.agent.updated',
      target: input.params.id,
      input: { agentId: input.params.agentId, autoWakeOnAll: input.body.autoWakeOnAll },
    });
    return serializeDates(binding);
  }),
  removeAgent: os.removeAgent.handler(async ({ input, context }) => {
    const { runs } = unwrapChannelResult(
      await channelRepo.removeAgentBinding(
        context.db,
        channelSubject(context),
        input.params.id,
        input.params.agentId,
      ),
      {
        not_found: (r) =>
          r.target === 'agent' ? AGENT_BINDING_MISSING : CHANNEL_NOT_FOUND_MESSAGE,
        forbidden: AGENT_BINDING_FORBIDDEN,
      },
    );
    const cancelledRuns = await cancelRemovedRuns(
      context,
      input.params.id,
      runs,
      'channel agent removal left runs uncancelled',
    );
    await auditChannel(context, {
      action: 'channel.agent.removed',
      target: input.params.id,
      input: { agentId: input.params.agentId, cancelledRuns },
    });
    return undefined;
  }),
  messages: os.messages.handler(async ({ input, context }) => {
    const result = await channelRepo.listMessages(
      context.db,
      channelSubject(context),
      input.params.id,
      {
        after: input.query.after,
        limit: input.query.limit,
        ...(input.query.before === undefined ? {} : { before: input.query.before }),
      },
    );
    if (result.kind === 'not_found') return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
    await auditChannelRead(context, { id: input.params.id, createdBy: result.createdBy });
    return result.items.map(repo.channels.toChannelMessage);
  }),
  postMessage: os.postMessage.handler(async ({ input, context }) => {
    const { id } = input.params;
    const principal = requireUser(context);
    const mentions = input.body.mentions ?? [];
    const mentionAll = input.body.mentionAll ?? false;
    if (mentions.length > 0 || mentionAll) {
      const role = await channelRepo.channelMemberRole(context.db, id, principal.businessId);
      if (role === null) return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
      if (role === 'viewer') return fail('FORBIDDEN', VIEWER_SPEAK_FORBIDDEN);
      await requireRunQueueCapacity();
    }
    const messageId = newId('channelMessage');
    const attachments = await writeChannelAttachments({
      root: context.config.WORKSPACES_DIR,
      channelId: id,
      messageId,
      inputs: input.body.attachments ?? [],
    });
    const { duplicate, message } = await postChannelMessageSafe(context, {
      channelId: id,
      messageId,
      hasAttachments: attachments.length > 0,
      cleanupLabel: 'channel attachment cleanup failed',
      post: () =>
        channelRepo.postMessage(context.db, channelSubject(context), id, {
          id: messageId,
          body: input.body.body ?? '',
          ...(input.body.clientMessageId === undefined
            ? {}
            : { clientMessageId: input.body.clientMessageId }),
          ...(mentions.length === 0 ? {} : { mentions }),
          ...(mentionAll ? { mentionAll } : {}),
          ...(attachments.length === 0 ? {} : { attachments }),
        }),
      errors: {
        not_found: CHANNEL_NOT_FOUND_MESSAGE,
        forbidden: VIEWER_SPEAK_FORBIDDEN,
        invalid_mentions: '只能 @ 已绑定且状态正常的智能体',
        too_many_wakes: `一次最多唤醒 ${CHANNEL_MAX_WAKE_AGENTS} 个智能体`,
      },
    });
    await auditChannel(context, {
      action: 'channel.message.posted',
      target: message.id,
      input: {
        channelId: id,
        mentions,
        mentionAll,
        attachmentCount: attachments.length,
        attachmentNames: attachments.map((attachment) => attachment.filename),
      },
      dedupeKey: `aud_chmsg_${idSuffix(message.id)}`,
    });
    await publishAndWakeChannelMessage(context, id, message);
    return { status: duplicate ? (200 as const) : (201 as const), body: message };
  }),
  markRead: os.markRead.handler(async ({ input, context }) => {
    const result = await channelRepo.markRead(
      context.db,
      channelSubject(context),
      input.params.id,
      input.body.seq,
    );
    if (result.kind === 'not_found') return fail('NOT_FOUND', CHANNEL_MEMBER_MISSING_MESSAGE);
    return { lastReadSeq: result.lastReadSeq };
  }),
};

export const channelsRouter = {
  ...channelsMainRouter,
  ...channelsControlRouter,
  ...channelsApprovalsRouter,
  ...channelsHandoffRouter,
  ...channelsRunsRouter,
};
