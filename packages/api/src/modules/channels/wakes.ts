import {
  copyChannelAttachmentsToConversation,
  envProviderDestination,
  providerRouteDestination,
  readChannelAttachment,
  sha256Hex,
} from '@agentport/core';
import { type Database, repo } from '@agentport/db';
import {
  type AgentRunJob,
  type ErrorCode,
  errorText,
  isTextAttachment,
  runEnqueueOptions,
} from '@agentport/shared';
import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { cleanupQueuedRunEnqueue } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { publishChannelMessageSafely } from './publish.js';

const channelRepo = repo.channels;
const channelWakeRepo = repo.channelWakes;

const WAKE_SWEEP_MS = 30_000;
const WAKE_MIN_AGE_MS = 5_000;
const WAKE_LEASE_MS = 120_000;
const WAKE_BATCH = 20;
const WAKE_MAX_ATTEMPTS = 5;
const WAKE_STOP_TIMEOUT_MS = 5_000;

const WAKE_FAILED_NOTICE = '智能体启动失败，请重新 @ 该智能体。';
const AGENT_GONE_NOTICE = '该智能体已不在频道内，本条消息未执行。';
const BINDING_INACTIVE_NOTICE = '该智能体在频道内已断开，本条消息未执行。';
const WAKE_ERROR_NOTICE: Partial<Record<ErrorCode, string | null>> = {
  CONTENT_BLOCKED: null,
  BUDGET_EXCEEDED: null,
  CONTENT_APPROVAL_REQUIRED:
    '消息需要外发审批，未发送给智能体。审批通过后请重新发送相同内容并 @ 智能体。',
  CONFLICT: '当前智能体正在处理上一轮消息，本条已保存；请等它结束后再 @ 继续。',
  AGENT_DISABLED: '该智能体已停用、归档或删除，本条消息未执行。',
  AGENT_BUDGET_EXCEEDED: '该智能体本月预算已用尽，本条消息未执行。',
  NOT_FOUND: AGENT_GONE_NOTICE,
};

type WakeContext = {
  db: Database;
  log: Logger;
  queue: Queue<AgentRunJob>;
  workspacesDir: string;
  anthropicBaseUrl: string | undefined;
};
type WakeRow = repo.channelWakes.ChannelWakeRow;
type WakeMessage = NonNullable<Awaited<ReturnType<typeof channelWakeRepo.getChannelWakeMessage>>>;
type WakeDispatchResult = { enqueued: number; skipped: number; retried: number; failed: number };
type WakeOutcome = keyof WakeDispatchResult;

const claimKey = (wake: WakeRow) => ({ id: wake.id, claimedAt: wake.claimedAt as Date });
const retryAt = (attempts: number) =>
  new Date(Date.now() + Math.min(5_000 * 2 ** (attempts - 1), 300_000));

async function postNotice(
  context: WakeContext,
  target: { channelId: string; agentId: string },
  body: string,
) {
  try {
    const notice = await channelRepo.postSystemMessage(context.db, { ...target, body });
    if (notice !== null) {
      await publishChannelMessageSafely(
        context.log,
        target.channelId,
        channelRepo.toChannelMessage(notice),
      );
    }
  } catch (err) {
    context.log.warn({ err, ...target }, 'channel wake notice failed');
  }
}

async function skipWake(context: WakeContext, wake: WakeRow, notice?: string): Promise<'skipped'> {
  if (
    (await channelWakeRepo.markChannelWakeSkipped(context.db, claimKey(wake))) &&
    notice !== undefined
  ) {
    await postNotice(context, wake, notice);
  }
  return 'skipped';
}

async function retryWake(context: WakeContext, wake: WakeRow, err: unknown): Promise<'retried'> {
  await channelWakeRepo.markChannelWakeRetry(context.db, {
    ...claimKey(wake),
    lastError: errorText(err),
    nextAttemptAt: retryAt(wake.attempts),
  });
  return 'retried';
}

async function failWake(
  context: WakeContext,
  wake: WakeRow,
  runId: string | null,
  lastError: string,
): Promise<'failed'> {
  if (runId !== null) {
    await cleanupQueuedRunEnqueue(
      context.db,
      context.log,
      runId,
      'channel wake queued run cleanup failed',
      {
        wakeId: wake.id,
      },
    );
  }
  if (await channelWakeRepo.markChannelWakeFailed(context.db, { ...claimKey(wake), lastError })) {
    await postNotice(context, wake, WAKE_FAILED_NOTICE);
  }
  return 'failed';
}

async function deliverWakeRun(
  context: WakeContext,
  wake: WakeRow,
  target: {
    runId: string;
    conversationId: string;
    prompt: string;
    agentSlug: string;
    message: WakeMessage;
  },
): Promise<WakeOutcome> {
  try {
    if (target.message.attachments.length > 0) {
      await copyChannelAttachmentsToConversation({
        root: context.workspacesDir,
        channelId: wake.channelId,
        messageId: wake.channelMessageId,
        slug: target.agentSlug,
        conversationId: target.conversationId,
        attachments: target.message.attachments,
      });
    }
    await context.queue.add(
      'run',
      {
        runId: target.runId,
        agentId: wake.agentId,
        conversationId: target.conversationId,
        prompt: target.prompt,
      },
      runEnqueueOptions(target.runId),
    );
  } catch (err) {
    return wake.attempts >= WAKE_MAX_ATTEMPTS
      ? failWake(context, wake, target.runId, errorText(err))
      : retryWake(context, wake, err);
  }
  await channelWakeRepo.markChannelWakeEnqueued(context.db, claimKey(wake));
  return 'enqueued';
}

async function admitAndDeliverWake(
  context: WakeContext,
  wake: WakeRow,
  agent: NonNullable<Awaited<ReturnType<typeof repo.agents.getAgent>>>,
  message: WakeMessage,
  bindingConversationId: string | null,
): Promise<WakeOutcome> {
  const authorBusinessId = message.authorBusinessId as string;
  const activeRun = await channelWakeRepo.findActiveChannelRunForAgent(context.db, {
    channelId: wake.channelId,
    agentId: wake.agentId,
  });
  const attachmentTexts = await Promise.all(
    message.attachments
      .filter(({ mimeType }) => isTextAttachment(mimeType))
      .map(async (attachment) => {
        const { data } = await readChannelAttachment({
          root: context.workspacesDir,
          channelId: wake.channelId,
          messageId: wake.channelMessageId,
          attachment,
        });
        return data.toString('utf8');
      }),
  );
  const checkPolicy = (runId: string | undefined) => {
    const scope =
      runId !== undefined
        ? { runId }
        : bindingConversationId !== null
          ? { conversationId: bindingConversationId }
          : {};
    return enforceContentPolicy({
      db: context.db,
      log: context.log,
      requestId: `channel-wake:${wake.id}`,
      actor: authorBusinessId,
      anthropicBaseUrl: context.anthropicBaseUrl,
      agentId: wake.agentId,
      origin: 'channel',
      sourceKind: 'channel_message',
      sourceId: wake.channelMessageId,
      channelId: wake.channelId,
      ...scope,
      texts: [message.body],
      extraTexts: [...attachmentTexts, ...message.attachments.map(({ filename }) => filename)],
      payload: ([body]) => ({
        data: body,
        binding: {
          channelId: wake.channelId,
          body,
          submittedBodyHash: sha256Hex(message.body),
          attachments: message.attachments.map(({ filename, sha256 }) => ({ filename, sha256 })),
        },
      }),
    });
  };
  const targetRunId = message.attachments.length === 0 ? activeRun?.id : undefined;
  let policyDecision = await checkPolicy(targetRunId);
  if (targetRunId !== undefined) {
    const appended = await repo.runInstructions.createRunInstruction(context.db, {
      runId: targetRunId,
      channelMessageId: wake.channelMessageId,
      body: policyDecision.payload,
      createdBy: authorBusinessId,
      fallbackDestination: providerRouteDestination(
        envProviderDestination(context.anthropicBaseUrl),
      ),
      wake: claimKey(wake),
      ...(policyDecision.approvalId === null
        ? {}
        : { consumePolicyApprovalId: policyDecision.approvalId }),
    });
    if (appended === 'enqueued') return 'enqueued';
    if (appended === 'claim_lost') return 'skipped';
    policyDecision = await checkPolicy(undefined);
  }
  const prompt = policyDecision.payload;
  const admitted = await repo.chat.admitChatRun(context.db, {
    agentId: wake.agentId,
    message: prompt,
    subject: { kind: 'user', businessId: authorBusinessId },
    ...(agent.publishedVersion === null ? {} : { agentVersion: agent.publishedVersion }),
    trigger: 'channel',
    channel: {
      channelId: wake.channelId,
      channelMessageId: wake.channelMessageId,
      filterContext:
        policyDecision.approvalId === null ? policyDecision.filterChannelContext : () => null,
    },
    ...(policyDecision.approvalId === null
      ? {}
      : { consumePolicyApprovalId: policyDecision.approvalId }),
    ...(policyDecision.eventId === null ? {} : { policyEventId: policyDecision.eventId }),
    ...(message.attachments.length === 0 ? {} : { attachments: message.attachments }),
  });
  return deliverWakeRun(context, wake, {
    runId: admitted.run.id,
    conversationId: admitted.conversationId,
    prompt,
    agentSlug: agent.slug,
    message,
  });
}

async function dispatchWake(context: WakeContext, wake: WakeRow): Promise<WakeOutcome> {
  const message = await channelWakeRepo.getChannelWakeMessage(context.db, wake.channelMessageId);
  if (message === null || message.channelArchivedAt !== null || message.authorBusinessId === null) {
    return skipWake(context, wake);
  }
  const trigger = {
    channelId: wake.channelId,
    channelMessageId: wake.channelMessageId,
    agentId: wake.agentId,
  };
  if (wake.attempts > WAKE_MAX_ATTEMPTS) {
    const run = await channelWakeRepo.findChannelRunByTrigger(context.db, trigger);
    return failWake(
      context,
      wake,
      run?.status === 'queued' ? run.id : null,
      'channel wake exceeded max attempts',
    );
  }
  const agent = await repo.agents.getAgent(context.db, wake.agentId);
  if (!agent) return skipWake(context, wake, AGENT_GONE_NOTICE);
  const existing = await channelWakeRepo.findChannelRunByTrigger(context.db, trigger);
  if (existing !== null) {
    if (existing.status === 'queued') {
      return deliverWakeRun(context, wake, {
        runId: existing.id,
        conversationId: existing.conversationId,
        prompt: existing.prompt,
        agentSlug: agent.slug,
        message,
      });
    }
    await channelWakeRepo.markChannelWakeEnqueued(context.db, claimKey(wake));
    return 'enqueued';
  }
  const binding = await channelWakeRepo.getChannelWakeBindingStatus(context.db, {
    channelId: wake.channelId,
    agentId: wake.agentId,
  });
  if (binding === null) return skipWake(context, wake, AGENT_GONE_NOTICE);
  if (binding.status !== 'active') return skipWake(context, wake, BINDING_INACTIVE_NOTICE);
  try {
    return await admitAndDeliverWake(context, wake, agent, message, binding.conversationId);
  } catch (err) {
    if (err instanceof AppError) {
      const mapped = WAKE_ERROR_NOTICE[err.code];
      return skipWake(
        context,
        wake,
        mapped === null ? err.message : (mapped ?? WAKE_FAILED_NOTICE),
      );
    }
    return retryWake(context, wake, err);
  }
}

export async function dispatchChannelWakes(
  input: WakeContext & { channelMessageId?: string; minAgeMs?: number; limit?: number },
): Promise<WakeDispatchResult> {
  const result: WakeDispatchResult = { enqueued: 0, skipped: 0, retried: 0, failed: 0 };
  let claimed: WakeRow[];
  try {
    claimed = await channelWakeRepo.claimChannelWakes(input.db, {
      limit: input.limit ?? WAKE_BATCH,
      minAgeMs: input.minAgeMs ?? 0,
      leaseMs: WAKE_LEASE_MS,
      ...(input.channelMessageId === undefined ? {} : { channelMessageId: input.channelMessageId }),
    });
  } catch (err) {
    input.log.error({ err }, 'channel wake claim failed');
    return result;
  }
  for (const wake of claimed) {
    try {
      result[await dispatchWake(input, wake)] += 1;
    } catch (err) {
      input.log.error({ err, wakeId: wake.id }, 'channel wake dispatch failed');
      try {
        result[await retryWake(input, wake, err)] += 1;
      } catch (markErr) {
        input.log.error({ err: markErr, wakeId: wake.id }, 'channel wake retry mark failed');
      }
    }
  }
  return result;
}

export function startChannelWakeSweeper(input: WakeContext): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    inFlight ??= (async () => {
      try {
        const result = await dispatchChannelWakes({
          ...input,
          minAgeMs: WAKE_MIN_AGE_MS,
          limit: WAKE_BATCH,
        });
        if (result.enqueued + result.skipped + result.retried + result.failed > 0) {
          input.log.info(result, 'channel wake sweep');
        }
      } catch (err) {
        input.log.error({ err }, 'channel wake sweep failed');
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
  void tick();
  const timer = setInterval(() => void tick(), WAKE_SWEEP_MS);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (inFlight === null) return;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      inFlight,
      new Promise<void>((resolveStop) => {
        stopTimer = setTimeout(resolveStop, WAKE_STOP_TIMEOUT_MS);
        stopTimer.unref();
      }),
    ]);
    if (stopTimer !== undefined) clearTimeout(stopTimer);
  };
}
