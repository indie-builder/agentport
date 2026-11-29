import { fail, isAppError, removeChannelInputs, writeChannelAttachments } from '@agentport/core';
import { newId, repo } from '@agentport/db';
import {
  ATTACHMENT_LIMITS,
  attachmentByteLimit,
  attachmentMimeForFilename,
  type ChannelMessage,
  channelMessageCreatedEvent,
  channelRunFinishedEvent,
  type ErrorCode,
  isActiveRunStatus,
  type MessageAttachment,
  type OutputFile,
} from '@agentport/shared';
import type { Logger } from 'pino';
import { auditOk, authorize, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import {
  AppError,
  CHANNEL_NOT_FOUND_MESSAGE,
  RUN_NOT_FOUND_MESSAGE,
  RUN_NOT_IN_CHANNEL_MESSAGE,
} from '../../http/errors.js';
import { serializeDates } from '../../http/route-helpers.js';
import {
  listWorkspaceOutputs,
  OUTPUT_MISSING_MESSAGE,
  readWorkspaceOutput,
} from '../../lib/outputs.js';
import { getQueue, publishChannelEventSafely } from '../../queue/producer.js';
import { loadReadableConversation } from '../chat/use-cases.js';
import { recheckRunApproval } from '../runs/approval-policy.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { dispatchChannelWakes } from './wakes.js';

export const channelSubject = (c: RequestContext) => ({ businessId: requireUser(c).businessId });

export async function auditChannelRead(
  c: RequestContext,
  channel: { id: string; createdBy: string },
) {
  if (
    !requireUser(c).grants.some(
      (g) => g.permissionId === 'conversations.read' && g.scope === 'platform',
    )
  )
    return;
  await authorize(c, 'conversations.read', {
    objectId: channel.id,
    createdBy: channel.createdBy,
    privateContent: true,
  });
}

const publishChannelMessageSafely = (
  log: Logger,
  channelId: string,
  message: ChannelMessage,
  fields: Record<string, unknown> = {},
) =>
  publishChannelEventSafely(log, channelId, channelMessageCreatedEvent(channelId, message), fields);

type ChannelResult = { kind: string };
type ErrorSpec<V> =
  | string
  | readonly [ErrorCode, string]
  | ((result: V) => string | readonly [ErrorCode, string]);
type ChannelErrorTable<T extends ChannelResult> = {
  [K in Exclude<T['kind'], 'ok'>]: ErrorSpec<Extract<T, { kind: K }>>;
};
const DEFAULT_ERROR_CODE: Record<string, ErrorCode> = {
  not_found: 'NOT_FOUND',
  forbidden: 'FORBIDDEN',
  conflict: 'CONFLICT',
  invalid_mentions: 'INVALID_INPUT',
  too_many_wakes: 'INVALID_INPUT',
};

export function unwrapChannelResult<T extends ChannelResult>(
  result: T,
  errors: ChannelErrorTable<T>,
): Extract<T, { kind: 'ok' }> {
  if (result.kind === 'ok') return result as Extract<T, { kind: 'ok' }>;
  const spec = (errors as Record<string, ErrorSpec<T> | undefined>)[result.kind];
  const resolved = typeof spec === 'function' ? spec(result) : spec;
  if (resolved === undefined) return fail('INTERNAL_ERROR', '未知频道操作错误');
  const [code, message] =
    typeof resolved === 'string'
      ? [DEFAULT_ERROR_CODE[result.kind] ?? 'INTERNAL_ERROR', resolved]
      : resolved;
  return fail(code, message);
}

async function discardChannelAttachments(
  c: RequestContext,
  channelId: string,
  messageId: string,
  label: string,
) {
  try {
    await removeChannelInputs({ root: c.config.WORKSPACES_DIR, channelId, messageId });
  } catch (err) {
    c.log.warn({ err, channelId, messageId }, label);
  }
}

export async function postChannelMessageSafe(
  c: RequestContext,
  opts: {
    channelId: string;
    messageId: string;
    hasAttachments: boolean;
    cleanupLabel: string;
    post: () => Promise<Awaited<ReturnType<typeof repo.channels.postMessage>>>;
    errors: ChannelErrorTable<Awaited<ReturnType<typeof repo.channels.postMessage>>>;
  },
): Promise<{ duplicate: boolean; message: ChannelMessage }> {
  const cleanup = () =>
    opts.hasAttachments
      ? discardChannelAttachments(c, opts.channelId, opts.messageId, opts.cleanupLabel)
      : Promise.resolve();
  let result: Awaited<ReturnType<typeof repo.channels.postMessage>>;
  try {
    result = await opts.post();
  } catch (err) {
    await cleanup();
    throw err;
  }
  if (result.kind !== 'ok' || result.duplicate) await cleanup();
  const ok = unwrapChannelResult(result, opts.errors);
  return { duplicate: ok.duplicate, message: repo.channels.toChannelMessage(ok.message) };
}

export async function publishAndWakeChannelMessage(
  c: RequestContext,
  channelId: string,
  message: ChannelMessage,
) {
  await publishChannelMessageSafely(c.log, channelId, message, { seq: message.seq });
  await dispatchChannelWakes({
    db: c.db,
    log: c.log,
    queue: getQueue(),
    workspacesDir: c.config.WORKSPACES_DIR,
    anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL,
    channelMessageId: message.id,
  });
}

type ControlRun = repo.channelControl.ControlRun;

export async function cancelChannelRun(
  c: RequestContext,
  channelId: string,
  run: ControlRun,
  recordNotice = false,
) {
  if (!isActiveRunStatus(run.status)) return false;
  const result = await cancelAgentRun(c, run.id);
  if (result === 'queued') {
    await publishChannelEventSafely(
      c.log,
      channelId,
      channelRunFinishedEvent({
        channelId,
        runId: run.id,
        agentId: run.agentId,
        status: 'cancelled',
      }),
      { runId: run.id },
    );
    if (recordNotice) {
      try {
        const notice = await repo.channels.postSystemMessage(c.db, {
          channelId,
          agentId: run.agentId,
          runId: run.id,
          allowArchived: true,
          body: '运行已停止，打开运行详情查看状态。',
        });
        if (notice !== null)
          await publishChannelMessageSafely(
            c.log,
            channelId,
            repo.channels.toChannelMessage(notice),
            { runId: run.id },
          );
      } catch (err) {
        c.log.warn({ err, runId: run.id }, 'channel stop notice failed');
      }
    }
  }
  return result !== null;
}

export async function cancelRunBatch(c: RequestContext, channelId: string, runs: ControlRun[]) {
  let cancelled = 0;
  const failedRunIds: string[] = [];
  for (const run of runs) {
    try {
      if (await cancelChannelRun(c, channelId, run)) cancelled += 1;
    } catch (err) {
      c.log.warn({ err, runId: run.id }, 'channel control cancel failed');
      failedRunIds.push(run.id);
    }
  }
  return { cancelled, failedRunIds };
}

export async function finalizeRunBatchCancel(
  c: RequestContext,
  channelId: string,
  runs: ControlRun[],
  spec: {
    action: string;
    target: string;
    input?: Record<string, unknown>;
    warnLabel: string;
    failureMessage: string;
  },
) {
  const { cancelled, failedRunIds } = await cancelRunBatch(c, channelId, runs);
  const failed = failedRunIds.length > 0;
  if (failed) c.log.warn({ channelId, failedRunIds }, spec.warnLabel);
  await auditOk(
    c,
    spec.action,
    spec.target,
    { ...spec.input, cancelledRuns: cancelled, ...(failed ? { failedRunIds } : {}) },
    { status: failed ? 'error' : 'ok' },
  );
  if (failed) throw new AppError('SERVICE_UNAVAILABLE', spec.failureMessage, { retryable: true });
}

const APPROVAL_CONFLICT = {
  decided: '该审批请求已被其他成员处理，请刷新后重试',
  decision_changed: '工具审批判定已变更，请让智能体重新发起',
  expired: '该审批请求已过期，请让智能体重新发起',
} as const;

export async function decideChannelApproval(
  c: RequestContext,
  channelId: string,
  approvalId: string,
  mode: 'approve' | 'deny',
) {
  const isApprove = mode === 'approve';
  const fn = isApprove
    ? repo.channelApprovals.approveChannelApproval
    : repo.channelApprovals.denyChannelApproval;
  const { approval } = unwrapChannelResult(
    await fn(
      c.db,
      { channelId, approvalId, businessId: requireUser(c).businessId },
      recheckRunApproval(c.log),
    ),
    {
      not_found: '审批请求不存在或不属于该频道',
      forbidden: isApprove ? '当前频道角色无权批准该请求' : '当前频道角色无权拒绝该请求',
      conflict: (r) =>
        r.reason === 'run_inactive'
          ? isApprove
            ? '运行已结束或尚未开始，无法批准；请刷新运行状态'
            : '运行已结束或尚未开始，无法拒绝；请刷新运行状态'
          : APPROVAL_CONFLICT[r.reason],
    },
  );
  await repo.notifications
    .markBySource(c.db, 'approval', `channel-approval:${approval.id}`)
    .catch((err: unknown) =>
      c.log.warn(
        { err, approvalId: approval.id },
        isApprove ? 'approval notification mark-read failed' : 'deny notification mark-read failed',
      ),
    );
  await auditOk(c, isApprove ? 'agent.run.approved' : 'agent.run.denied', approval.runId, {
    approvalId: approval.id,
    serverId: approval.serverId,
    toolName: approval.toolName,
  });
  return serializeDates(approval);
}

export async function memberChannelRun(c: RequestContext, channelId: string, runId: string) {
  return (
    (await repo.channelControl.getChannelRunForMember(
      c.db,
      requireUser(c).businessId,
      channelId,
      runId,
    )) ?? fail('NOT_FOUND', RUN_NOT_IN_CHANNEL_MESSAGE)
  );
}

export async function runConversation(c: RequestContext, runId: string) {
  return (await repo.runs.getRunDetail(c.db, runId)) ?? fail('NOT_FOUND', RUN_NOT_FOUND_MESSAGE);
}

export async function readChannelRunOutput(
  c: RequestContext,
  channelId: string,
  runId: string,
  path: string,
): Promise<{ file: OutputFile; data: Buffer }> {
  await memberChannelRun(c, channelId, runId);
  const detail = await runConversation(c, runId);
  const slug = await repo.agents.findAgentSlug(c.db, detail.conversation.agentId);
  if (slug === null) return fail('NOT_FOUND', OUTPUT_MISSING_MESSAGE);
  try {
    return await readWorkspaceOutput(c, {
      slug,
      conversationId: detail.conversation.id,
      runId,
      path,
    });
  } catch (err) {
    if (isAppError(err) && err.code === 'NOT_FOUND')
      return fail('NOT_FOUND', OUTPUT_MISSING_MESSAGE);
    if (isAppError(err) && err.code === 'INVALID_INPUT')
      return fail('INVALID_INPUT', '所选成果路径不合法；请刷新成果列表后重试');
    throw err;
  }
}

const clip = (v: string, max: number) => {
  const chars = Array.from(v);
  return chars.length <= max ? v : chars.slice(0, max).join('');
};

export async function executeChannelHandoff(
  c: RequestContext,
  channelId: string,
  body: { sourceRunId: string; targetAgentId: string; note?: string | undefined },
) {
  const businessId = requireUser(c).businessId;
  const subject = { businessId };
  const detail = await repo.channels.getChannelDetail(c.db, subject, channelId);
  if ('kind' in detail) return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
  const role = detail.members.find((m) => m.businessId === businessId)?.role;
  if (role === undefined) return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
  if (role === 'viewer') return fail('FORBIDDEN', 'viewer 不能发起交接');
  if (detail.channel.archivedAt !== null) return fail('CONFLICT', '频道已关闭，不能发起交接');
  const binding = detail.agentBindings.find((item) => item.agentId === body.targetAgentId);
  if (binding?.status !== 'active') return fail('NOT_FOUND', '目标智能体不在频道内或已断开');
  const targetAgent = await repo.agents.getAgent(c.db, body.targetAgentId);
  if (!targetAgent?.enabled) return fail('NOT_FOUND', '目标智能体不存在或已停用');
  if (
    (await repo.channelWakes.findActiveChannelRunForAgent(c.db, {
      channelId,
      agentId: targetAgent.id,
    })) !== null
  ) {
    return fail('CONFLICT', '目标智能体正在运行，请等本轮结束后再交接');
  }
  const source = await repo.runs.getRunDetail(c.db, body.sourceRunId);
  const sourceMissing = '来源运行不存在，可能已被删除';
  if (!source) return fail('NOT_FOUND', sourceMissing);
  if (source.run.channelId !== null) {
    if (
      !(await repo.channelControl.getChannelRunForMember(
        c.db,
        businessId,
        source.run.channelId,
        source.run.id,
      ))
    ) {
      return fail('NOT_FOUND', sourceMissing);
    }
  } else {
    await loadReadableConversation(c, source.run.conversationId);
  }
  if (isActiveRunStatus(source.run.status)) return fail('CONFLICT', '运行结束后才能交接');
  if (source.run.agentId === targetAgent.id)
    return fail('INVALID_INPUT', '不能交接给来源智能体自身');
  const sourceAgent = await repo.agents.getAgent(c.db, source.run.agentId);
  if (!sourceAgent) return fail('NOT_FOUND', '来源智能体不存在，可能已被删除');

  const triggerMessage =
    source.run.channelId !== null && source.run.channelTriggerMessageId !== null
      ? await repo.channels.getMessageForMember(
          c.db,
          businessId,
          source.run.channelId,
          source.run.channelTriggerMessageId,
        )
      : null;
  const firstUser = triggerMessage?.body || source.steps.find((s) => s.kind === 'user')?.text || '';
  const lastAssistant = [...source.steps].reverse().find((s) => s.kind === 'assistant')?.text;
  const outputs = await listWorkspaceOutputs(c, {
    slug: sourceAgent.slug,
    conversationId: source.run.conversationId,
    runId: source.run.id,
    limit: 20,
  });
  const messageId = newId('channelMessage');
  const picked: OutputFile[] = [];
  let pickedBytes = 0;
  for (const file of outputs.items) {
    if (picked.length >= ATTACHMENT_LIMITS.count) break;
    const mime = attachmentMimeForFilename(file.path);
    if (
      mime === null ||
      file.size === 0 ||
      file.size > attachmentByteLimit(mime) ||
      pickedBytes + file.size > ATTACHMENT_LIMITS.totalBytes
    )
      continue;
    picked.push(file);
    pickedBytes += file.size;
  }
  const written: MessageAttachment[] = [];
  try {
    for (const file of picked) {
      try {
        const { data } = await readWorkspaceOutput(c, {
          slug: sourceAgent.slug,
          conversationId: source.run.conversationId,
          runId: source.run.id,
          path: file.path,
        });
        const [attachment] = await writeChannelAttachments({
          root: c.config.WORKSPACES_DIR,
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
          c.log.warn({ err, path: file.path }, 'handoff output attachment skipped');
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    if (picked.length > 0)
      await discardChannelAttachments(
        c,
        channelId,
        messageId,
        'channel handoff attachment cleanup failed',
      );
    throw err;
  }

  const handoffBody = clip(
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
        : outputs.items.map((f) => `- ${f.path}`)),
      ...(body.note ? ['', '备注：', body.note] : []),
      '',
      `请「${targetAgent.name}」基于以上上下文继续推进。`,
    ].join('\n'),
    32000,
  );
  const { duplicate, message } = await postChannelMessageSafe(c, {
    channelId,
    messageId,
    hasAttachments: written.length > 0,
    cleanupLabel: 'channel handoff attachment cleanup failed',
    post: () =>
      repo.channels.postMessage(c.db, subject, channelId, {
        id: messageId,
        body: handoffBody,
        mentions: [targetAgent.id],
        ...(written.length ? { attachments: written } : {}),
      }),
    errors: {
      not_found: CHANNEL_NOT_FOUND_MESSAGE,
      forbidden: 'viewer 不能发起交接',
      invalid_mentions: '目标智能体不在频道内或状态异常',
      too_many_wakes: '一次最多唤醒一个目标智能体',
    },
  });
  if (duplicate) return fail('CONFLICT', '交接消息重复，请刷新后重试');
  await publishAndWakeChannelMessage(c, channelId, message);
  await auditOk(c, 'channel.handoff.created', message.id, {
    channelId,
    sourceRunId: source.run.id,
    targetAgentId: targetAgent.id,
    attachmentCount: written.length,
  });
  return message;
}
