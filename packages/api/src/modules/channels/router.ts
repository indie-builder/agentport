import { channelsContract } from '@agentport/contract/channels';
import { ACCOUNT_NOT_FOUND_MESSAGE, fail, writeChannelAttachments } from '@agentport/core';
import { idSuffix, newId, repo } from '@agentport/db';
import {
  CHANNEL_MAX_WAKE_AGENTS,
  type ChannelDetail,
  type ChannelListItem,
  outputContentSchema,
  publicRunQuestion,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { auditOk, authorizeObject, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import {
  CHANNEL_MEMBER_MISSING_MESSAGE,
  CHANNEL_NOT_FOUND_MESSAGE,
  RUN_NOT_IN_CHANNEL_MESSAGE,
} from '../../http/errors.js';
import { cursorOption, invalidCursor } from '../../http/pagination.js';
import { mapCursorPage, serializeDates } from '../../http/route-helpers.js';
import { listWorkspaceOutputs, previewText } from '../../lib/outputs.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { answerRunQuestion, toRunDetail } from '../runs/stream.js';
import {
  auditChannelRead,
  cancelChannelRun,
  cancelRunBatch,
  channelSubject,
  decideChannelApproval,
  executeChannelHandoff,
  finalizeRunBatchCancel,
  memberChannelRun,
  postChannelMessageSafe,
  publishAndWakeChannelMessage,
  readChannelRunOutput,
  runConversation,
  unwrapChannelResult,
} from './runtime.js';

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

const toDetail = (d: repo.channels.ChannelDetail): ChannelDetail => ({
  ...serializeDates(d.channel),
  members: d.members.map(serializeDates),
  agentBindings: d.agentBindings.map(serializeDates),
});

async function requireAgentManageAccess(context: RequestContext, channelId: string) {
  unwrapChannelResult(
    await channelRepo.getChannelManageAccess(context.db, channelSubject(context), channelId),
    {
      not_found: CHANNEL_NOT_FOUND_MESSAGE,
      forbidden: AGENT_BINDING_FORBIDDEN,
    },
  );
}

async function cancelRemovedRuns(
  context: RequestContext,
  channelId: string,
  runs: repo.channelControl.ControlRun[],
  warnMessage: string,
) {
  const cancel = await cancelRunBatch(context, channelId, runs);
  if (cancel.failedRunIds.length > 0)
    context.log.warn({ channelId, failedRunIds: cancel.failedRunIds }, warnMessage);
  return cancel.cancelled;
}

const os = implement(channelsContract).$context<RequestContext>();
export const channelsRouter = os.router({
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
    await auditOk(context, 'channel.created', channel.id, {
      name: channel.name,
      description: channel.description,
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
    await auditOk(context, 'channel.updated', channel.id, input.body);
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
    await auditOk(
      context,
      'channel.member.added',
      input.params.id,
      { role: input.body.role },
      { subjectBusinessId: member.businessId },
    );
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
    await auditOk(
      context,
      'channel.member.role_updated',
      input.params.id,
      { role: input.body.role },
      { subjectBusinessId: member.businessId },
    );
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
    await auditOk(
      context,
      'channel.member.removed',
      input.params.id,
      { cancelledRuns },
      { subjectBusinessId: input.params.businessId },
    );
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
    await auditOk(context, 'channel.agent.bound', input.params.id, { agentId, autoWakeOnAll });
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
        {
          autoWakeOnAll: input.body.autoWakeOnAll,
        },
      ),
      {
        not_found: (r) =>
          r.target === 'agent' ? AGENT_BINDING_MISSING : CHANNEL_NOT_FOUND_MESSAGE,
        forbidden: AGENT_BINDING_FORBIDDEN,
      },
    );
    await auditOk(context, 'channel.agent.updated', input.params.id, {
      agentId: input.params.agentId,
      autoWakeOnAll: input.body.autoWakeOnAll,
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
    await auditOk(context, 'channel.agent.removed', input.params.id, {
      agentId: input.params.agentId,
      cancelledRuns,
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
    await auditOk(
      context,
      'channel.message.posted',
      message.id,
      {
        channelId: id,
        mentions,
        mentionAll,
        attachmentCount: attachments.length,
        attachmentNames: attachments.map((a) => a.filename),
      },
      { dedupeKey: `aud_chmsg_${idSuffix(message.id)}` },
    );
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
  activeRuns: os.activeRuns.handler(async ({ input, context }) => {
    const { runs } = unwrapChannelResult(
      await repo.channelControl.listActiveRuns(
        context.db,
        requireUser(context).businessId,
        input.params.id,
      ),
      { not_found: CHANNEL_MEMBER_MISSING_MESSAGE },
    );
    return {
      items: runs.map((run) => ({
        runId: run.id,
        agentId: run.agentId,
        status: run.status,
        initiatedBy: run.initiatedBy,
        startedAt: run.startedAt?.toISOString() ?? null,
      })),
    };
  }),
  stopRun: os.stopRun.handler(async ({ input, context }) => {
    const { id, runId } = input.params;
    const { run } = unwrapChannelResult(
      await repo.channelControl.stopRun(context.db, requireUser(context).businessId, id, runId),
      {
        not_found: (r) =>
          r.target === 'run' ? RUN_NOT_IN_CHANNEL_MESSAGE : CHANNEL_MEMBER_MISSING_MESSAGE,
        forbidden: (r) =>
          r.reason === 'run_owner'
            ? '只有触发该运行的成员或频道管理员可以停止'
            : 'viewer 不能停止运行',
      },
    );
    if (await cancelChannelRun(context, id, run, true))
      await auditOk(context, 'agent.run.cancelled', run.id);
    return { ok: true };
  }),
  disconnectAgent: os.disconnectAgent.handler(async ({ input, context }) => {
    const { id, agentId } = input.params;
    const { runs } = unwrapChannelResult(
      await repo.channelControl.disconnectAgent(
        context.db,
        requireUser(context).businessId,
        id,
        agentId,
      ),
      {
        not_found: (r) =>
          r.target === 'agent' ? '智能体未加入该频道' : CHANNEL_MEMBER_MISSING_MESSAGE,
        forbidden: '仅频道 owner 或 admin 可以断开智能体',
      },
    );
    await finalizeRunBatchCancel(context, id, runs, {
      action: 'channel.agent.disconnected',
      target: agentId,
      input: { channelId: id },
      warnLabel: 'channel disconnect left runs uncancelled',
      failureMessage: '智能体已断开，但部分运行未能停止，请重试',
    });
    return undefined;
  }),
  close: os.close.handler(async ({ input, context }) => {
    const { id } = input.params;
    const { runs, archivedAt } = unwrapChannelResult(
      await repo.channelControl.closeChannel(context.db, requireUser(context).businessId, id),
      { not_found: CHANNEL_MEMBER_MISSING_MESSAGE, forbidden: '仅频道 owner 可以关闭频道' },
    );
    await finalizeRunBatchCancel(context, id, runs, {
      action: 'channel.closed',
      target: id,
      warnLabel: 'channel close left runs uncancelled',
      failureMessage: '频道已关闭，但部分运行未能停止，请重试',
    });
    return { id, archivedAt: archivedAt.toISOString() };
  }),
  approvals: os.approvals.handler(async ({ input, context }) => {
    const { items } = unwrapChannelResult(
      await repo.channelApprovals.listChannelApprovals(context.db, {
        channelId: input.params.id,
        businessId: requireUser(context).businessId,
      }),
      { not_found: CHANNEL_MEMBER_MISSING_MESSAGE },
    );
    return { items: items.map(serializeDates) };
  }),
  approve: os.approve.handler(({ input, context }) =>
    decideChannelApproval(context, input.params.id, input.params.approvalId, 'approve'),
  ),
  deny: os.deny.handler(({ input, context }) =>
    decideChannelApproval(context, input.params.id, input.params.approvalId, 'deny'),
  ),
  handoff: os.handoff.handler(({ input, context }) =>
    executeChannelHandoff(context, input.params.id, input.body),
  ),
  runDetail: os.runDetail.handler(async ({ input, context }) => {
    await memberChannelRun(context, input.params.id, input.params.runId);
    return toRunDetail(await runConversation(context, input.params.runId));
  }),
  runQuestions: os.runQuestions.handler(async ({ input, context }) => {
    await memberChannelRun(context, input.params.id, input.params.runId);
    return {
      items: (await repo.questions.listQuestions(context.db, input.params.runId)).map(
        publicRunQuestion,
      ),
    };
  }),
  respondToRunQuestion: os.respondToRunQuestion.handler(async ({ input, context }) => {
    const { id, runId, requestId } = input.params;
    const businessId = requireUser(context).businessId;
    const access = await memberChannelRun(context, id, runId);
    if (
      access.role === 'viewer' ||
      (access.role === 'member' && access.run.initiatedBy !== businessId)
    ) {
      return fail('FORBIDDEN', '当前频道角色无权回答该提问');
    }
    return answerRunQuestion(context, runId, requestId, input.body);
  }),
  runOutputs: os.runOutputs.handler(async ({ input, context }) => {
    const { id, runId } = input.params;
    await memberChannelRun(context, id, runId);
    const detail = await runConversation(context, runId);
    const slug = await repo.agents.findAgentSlug(context.db, detail.conversation.agentId);
    const { limit, cursor } = input.query;
    if (slug === null) {
      if (cursor !== undefined) invalidCursor();
      return { items: [], nextCursor: null };
    }
    return listWorkspaceOutputs(context, {
      slug,
      conversationId: detail.conversation.id,
      limit,
      ...(cursor === undefined ? {} : { before: cursor }),
      runId,
    });
  }),
  runOutputContent: os.runOutputContent.handler(async ({ input, context }) => {
    const { file, data } = await readChannelRunOutput(
      context,
      input.params.id,
      input.params.runId,
      input.query.path,
    );
    const preview = previewText(data, file.mediaType);
    if (!preview.ok) fail(preview.code, preview.message);
    return outputContentSchema.parse({ file, content: preview.content });
  }),
});
