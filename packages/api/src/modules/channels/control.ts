import { channelsContract } from '@agentport/contract/channels';
import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import { channelRunFinishedEvent, isActiveRunStatus } from '@agentport/shared';
import { implement } from '@orpc/server';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { requireUser } from '../../http/access.js';
import type { HttpEnv, NativeHttpDependencies, RequestContext } from '../../http/context.js';
import { parseRequest, requestContext } from '../../http/context.js';
import {
  AppError,
  CHANNEL_MEMBER_MISSING_MESSAGE,
  RUN_NOT_IN_CHANNEL_MESSAGE,
} from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/sse.js';
import { publishChannelEventSafely } from '../../queue/producer.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { writeChatEvent } from '../runs/events.js';
import { relayRunEvents } from '../runs/stream.js';
import { publishChannelMessageSafely } from './publish.js';
import { auditChannel, unwrapChannelResult } from './result.js';

const channelControl = repo.channelControl;
type ControlRun = repo.channelControl.ControlRun;

async function cancelRun(
  context: RequestContext,
  channelId: string,
  run: ControlRun,
  recordNotice = false,
): Promise<boolean> {
  if (!isActiveRunStatus(run.status)) return false;
  const result = await cancelAgentRun(context, run.id);
  if (result === 'queued') {
    await publishChannelEventSafely(
      context.log,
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
        const notice = await repo.channels.postSystemMessage(context.db, {
          channelId,
          agentId: run.agentId,
          runId: run.id,
          allowArchived: true,
          body: '运行已停止，打开运行详情查看状态。',
        });
        if (notice !== null) {
          await publishChannelMessageSafely(
            context.log,
            channelId,
            repo.channels.toChannelMessage(notice),
            { runId: run.id },
          );
        }
      } catch (err) {
        context.log.warn({ err, runId: run.id }, 'channel stop notice failed');
      }
    }
  }
  return result !== null;
}

export async function cancelRunBatch(
  context: RequestContext,
  channelId: string,
  runs: ControlRun[],
): Promise<{ cancelled: number; failedRunIds: string[] }> {
  let cancelled = 0;
  const failedRunIds: string[] = [];
  for (const run of runs) {
    try {
      if (await cancelRun(context, channelId, run)) cancelled += 1;
    } catch (err) {
      context.log.warn({ err, runId: run.id }, 'channel control cancel failed');
      failedRunIds.push(run.id);
    }
  }
  return { cancelled, failedRunIds };
}

async function finalizeRunBatchCancel(
  context: RequestContext,
  channelId: string,
  runs: ControlRun[],
  spec: {
    action: string;
    target: string;
    input?: Record<string, unknown>;
    warnLabel: string;
    failureMessage: string;
  },
): Promise<void> {
  const cancel = await cancelRunBatch(context, channelId, runs);
  const failed = cancel.failedRunIds.length > 0;
  if (failed) {
    context.log.warn({ channelId, failedRunIds: cancel.failedRunIds }, spec.warnLabel);
  }
  await auditChannel(context, {
    action: spec.action,
    target: spec.target,
    input: {
      ...spec.input,
      cancelledRuns: cancel.cancelled,
      ...(failed ? { failedRunIds: cancel.failedRunIds } : {}),
    },
    status: failed ? 'error' : 'ok',
  });
  if (failed) {
    throw new AppError('SERVICE_UNAVAILABLE', spec.failureMessage, { retryable: true });
  }
}

const os = implement(channelsContract).$context<RequestContext>();
export const channelsControlRouter = {
  activeRuns: os.activeRuns.handler(async ({ input, context }) => {
    const { runs } = unwrapChannelResult(
      await channelControl.listActiveRuns(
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
      await channelControl.stopRun(context.db, requireUser(context).businessId, id, runId),
      {
        not_found: (r) =>
          r.target === 'run' ? RUN_NOT_IN_CHANNEL_MESSAGE : CHANNEL_MEMBER_MISSING_MESSAGE,
        forbidden: (r) =>
          r.reason === 'run_owner'
            ? '只有触发该运行的成员或频道管理员可以停止'
            : 'viewer 不能停止运行',
      },
    );
    if (await cancelRun(context, id, run, true)) {
      await auditChannel(context, { action: 'agent.run.cancelled', target: run.id });
    }
    return { ok: true };
  }),
  disconnectAgent: os.disconnectAgent.handler(async ({ input, context }) => {
    const { id, agentId } = input.params;
    const { runs } = unwrapChannelResult(
      await channelControl.disconnectAgent(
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
      await channelControl.closeChannel(context.db, requireUser(context).businessId, id),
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
};

export function registerChannelRunEventsHttp(
  app: Hono<HttpEnv>,
  deps: NativeHttpDependencies,
): void {
  app.get('/api/channels/:id/runs/:runId/events', access({ kind: 'authenticated' }), async (c) => {
    const context = requestContext(c);
    const { params } = parseRequest(
      c,
      z.object({ params: z.object({ id: z.string().min(1), runId: z.string().min(1) }) }),
    );
    const { id, runId } = params;
    const businessId = requireUser(context).businessId;
    const loadRun = () => channelControl.getChannelRunForMember(context.db, businessId, id, runId);
    const initial = await loadRun();
    if (!initial) return fail('NOT_FOUND', RUN_NOT_IN_CHANNEL_MESSAGE);
    beginSse(c, deps.timeout);
    return streamSSE(c, async (stream) => {
      await relayRunEvents({
        stream,
        signal: c.req.raw.signal,
        runId,
        initialRun: initial.run,
        log: context.log,
        domain: {
          load: async () => {
            const current = await loadRun();
            return current
              ? { kind: 'run', run: current.run }
              : { kind: 'unavailable', reason: 'missing' };
          },
          guard: async () => {
            try {
              return (await loadRun()) ? 'ok' : 'forbidden';
            } catch {
              return 'error';
            }
          },
          writeUnavailable: async () => {
            try {
              await writeChatEvent(stream, {
                type: 'run_unavailable',
                message: '运行记录已不存在，或当前账户已无权读取该频道运行，已停止接收。',
              });
            } catch (err) {
              context.log.warn({ err, runId }, 'channel run sse lost-access write failed');
            }
          },
          labels: {
            recheckFailed: 'channel run sse recheck failed',
            writeFailed: 'channel run sse write failed',
            subscribeFailed: 'channel run sse subscribe failed',
            guardFailed: 'channel run sse membership check failed',
          },
        },
      });
    });
  });
}
