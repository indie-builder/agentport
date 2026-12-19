import { decryptSecrets, fail } from '@agentport/core';
import { repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Hono } from 'hono';

import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { subscribeRun } from '../../queue/producer.js';
import { getSharedRedis } from '../../redis/client.js';
import { startRun } from '../chat/use-cases.js';
import { cancelAgentRun } from '../runs/enqueue.js';
import { loadPrincipal } from './auth.js';
import {
  deriveImSessionKey,
  type ImChannelSecrets,
  type ImEndpointGuardOptions,
  type ImReplyContext,
  parseImInboundRequest,
  parseImSlashCommand,
  sendImReply,
} from './im-adapters.js';

const IM_BODY_LIMIT = 1_048_576;
const IM_DEDUPE_TTL_SEC = 300;
const IM_RUN_WAIT_TIMEOUT_MS = 5 * 60_000;
const IM_MISSING_MESSAGE = 'IM 机器人渠道不存在或已停用';

export async function claimImEventDedupe(
  redisUrl: string,
  channelId: string,
  eventId: string,
  execSet?: (key: string, ttlSec: number) => Promise<boolean>,
): Promise<boolean> {
  const key = `im:dedupe:${channelId}:${eventId}`;
  if (execSet) return execSet(key, IM_DEDUPE_TTL_SEC);
  const client = await getSharedRedis(redisUrl);
  const res = await client.send('SET', [key, '1', 'EX', String(IM_DEDUPE_TTL_SEC), 'NX']);
  return res === 'OK';
}

function buildGuard(ctx: H.RequestContext): ImEndpointGuardOptions {
  return {
    nodeEnv: ctx.config.NODE_ENV,
    allowlist: ctx.config.WEBHOOK_PRIVATE_HOST_ALLOWLIST,
  };
}

function fireReply(
  ctx: H.RequestContext,
  channel: repo.imChannels.ImChannelRow,
  secrets: ImChannelSecrets,
  replyContext: ImReplyContext,
  text: string,
): void {
  const safeText = S.redactSecrets(text);
  void sendImReply({
    config: channel.config,
    secrets,
    replyContext,
    text: safeText,
    guard: buildGuard(ctx),
  }).catch((err: unknown) => {
    ctx.log.warn({ err, channelId: channel.id, platform: channel.platform }, 'im reply delivery failed');
  });
}

function collectAndDeliverRunReply(
  ctx: H.RequestContext,
  channel: repo.imChannels.ImChannelRow,
  secrets: ImChannelSecrets,
  replyContext: ImReplyContext,
  runId: string,
): void {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), IM_RUN_WAIT_TIMEOUT_MS);
  const chunks: string[] = [];
  const streamedBlocks = new Set<string>();
  let settled = false;

  void (async () => {
    try {
      const done = Promise.withResolvers<string>();
      const finish = (reply: string) => {
        if (settled) return;
        settled = true;
        done.resolve(reply);
      };
      const sub = await subscribeRun(
        runId,
        async (ev) => {
          if (settled) return;
          if (ev.type === 'text_delta' && !ev.parentToolUseId) {
            const key = ev.streamBlockId ?? String(ev.blockIndex ?? 0);
            streamedBlocks.add(key);
            chunks.push(ev.text);
            return;
          }
          if (ev.type === 'assistant_text' && !ev.parentToolUseId) {
            const key = ev.streamBlockId ?? String(ev.blockIndex ?? 0);
            if (!streamedBlocks.has(key) && ev.text) chunks.push(ev.text);
            return;
          }
          if (ev.type === 'run_finished') {
            if (ev.status === 'succeeded') {
              finish(chunks.join('').trim() || '已完成处理。');
            } else if (ev.status === 'cancelled') {
              finish('本次回复已停止。');
            } else if (ev.status === 'timeout') {
              finish('本次处理超时，请稍后重试。');
            } else {
              finish('本次处理失败，请稍后重试。');
            }
            return;
          }
          if (ev.type === 'error' || ev.type === 'run_unavailable') {
            finish('对话服务暂时不可用，请稍后重试。');
          }
        },
        ac.signal,
      );
      ac.signal.addEventListener(
        'abort',
        () => {
          sub.close();
          finish(chunks.join('').trim() || '本次处理超时，请稍后重试。');
        },
        { once: true },
      );
      const finalReply = await done.promise;
      sub.close();
      await sendImReply({
        config: channel.config,
        secrets,
        replyContext,
        text: S.redactSecrets(finalReply),
        guard: buildGuard(ctx),
      });
    } catch (err) {
      ctx.log.warn({ err, channelId: channel.id, runId }, 'im background run delivery failed');
    } finally {
      clearTimeout(timer);
    }
  })();
}

function buildHelpReply(channel: repo.imChannels.ImChannelRow): string {
  const lines = [
    channel.welcomeMessage?.trim() || `欢迎使用 ${channel.name} 智能助手`,
    '',
    '可用命令：',
    '/help - 查看使用说明',
    '/clear - 清空当前上下文并开启新会话',
    '/stop - 停止当前正在进行的回复',
  ];
  return lines.join('\n');
}

async function handleImCallback(c: H.HttpContext, method: 'GET' | 'POST') {
  const ctx = H.requestContext(c);
  const channelId = c.req.param('channelId')?.trim() ?? '';
  if (!channelId || !S.isTypeId('imChannel', channelId)) fail('NOT_FOUND', IM_MISSING_MESSAGE);
  const channel = await repo.imChannels.getImChannelInternal(ctx.db, channelId);
  if (!channel?.enabled) fail('NOT_FOUND', IM_MISSING_MESSAGE);

  const secrets: ImChannelSecrets = channel.encryptedSecrets
    ? await decryptSecrets(channel.encryptedSecrets, ctx.config.APP_SECRET_KEY)
    : {};
  const rawBody = method === 'POST' ? await c.req.text() : '';
  const query = c.req.query();
  const parsed = parseImInboundRequest(channel.platform, channel.config, secrets, {
    method,
    headers: c.req.raw.headers,
    query,
    rawBody,
  });

  if (parsed.kind === 'challenge') {
    return new Response(parsed.body, {
      status: parsed.status,
      headers: { 'content-type': parsed.contentType },
    });
  }
  if (parsed.kind === 'ignore') return c.json({ ok: true });

  const claimed = await claimImEventDedupe(ctx.config.REDIS_URL, channel.id, parsed.eventId);
  if (!claimed) return c.json({ ok: true, deduplicated: true });

  const externalSessionKey = deriveImSessionKey(channel.sessionMode, parsed);
  const slash = parseImSlashCommand(parsed.text);
  if (slash === 'help') {
    fireReply(ctx, channel, secrets, parsed.replyContext, buildHelpReply(channel));
    return c.json({ ok: true });
  }
  if (slash === 'clear') {
    await repo.imChannels.deleteImBinding(ctx.db, channel.id, externalSessionKey);
    fireReply(ctx, channel, secrets, parsed.replyContext, '已清空当前对话上下文，下次发送消息将开启新会话。');
    return c.json({ ok: true });
  }
  if (slash === 'stop') {
    const binding = await repo.imChannels.findImBinding(ctx.db, channel.id, externalSessionKey);
    let stopped = false;
    if (binding) {
      const ar = schema.agentRuns;
      const [active] = await ctx.db
        .select({ id: ar.id })
        .from(ar)
        .where(and(eq(ar.conversationId, binding.conversationId), inArray(ar.status, [...S.ACTIVE_RUN_STATUSES])))
        .orderBy(desc(ar.createdAt), desc(ar.id))
        .limit(1);
      if (active) {
        const res = await cancelAgentRun(ctx, active.id);
        stopped = res !== null;
      }
    }
    fireReply(
      ctx,
      channel,
      secrets,
      parsed.replyContext,
      stopped ? '已请求停止当前正在进行的回复。' : '当前没有正在进行的回复。',
    );
    return c.json({ ok: true });
  }

  const agent = await repo.agents.getAgent(ctx.db, channel.agentId);
  if (!agent?.enabled || repo.agents.isAgentInactive(agent)) {
    fireReply(ctx, channel, secrets, parsed.replyContext, '当前关联的智能体不可用，请联系管理员。');
    return c.json({ ok: true });
  }

  const binding = await repo.imChannels.findImBinding(ctx.db, channel.id, externalSessionKey);
  let boundConversationId: string | undefined;
  if (binding) {
    const existingConv = await repo.chat.getConversation(ctx.db, binding.conversationId);
    if (existingConv && existingConv.agentId === channel.agentId) boundConversationId = existingConv.id;
  }

  const principal = await loadPrincipal(ctx, channel.createdBy, 'IM 机器人渠道所属账户不可用');
  const started = await startRun(
    principal,
    {
      agentId: channel.agentId,
      message: parsed.text,
      ...(boundConversationId !== undefined && { conversationId: boundConversationId }),
    },
    ctx,
    {
      trigger: 'event',
      auditInput: { imChannelId: channel.id, imPlatform: channel.platform, externalSessionKey },
      metadata: {
        imChannelId: channel.id,
        imPlatform: channel.platform,
        externalSessionKey,
      },
    },
  );
  if (!started) fail('INTERNAL_ERROR', 'IM 机器人对话创建失败');

  await repo.imChannels.upsertImBinding(ctx.db, {
    channelId: channel.id,
    externalSessionKey,
    conversationId: started.conversationId,
  });

  collectAndDeliverRunReply(ctx, channel, secrets, parsed.replyContext, started.runId);
  return c.json({ ok: true, runId: started.runId });
}

export function registerImHttp(app: Hono<H.HttpEnv>): void {
  const imSvc = access({
    kind: 'service',
    boundary: 'webhook',
    reason: 'IM bot callback authenticates with platform signature or encryption key',
  });
  const bodyLimit = requestBodyLimit(IM_BODY_LIMIT);

  app.get('/api/im/callback/:channelId', imSvc, (c) => handleImCallback(c, 'GET'));
  app.post('/api/im/callback/:channelId', bodyLimit, imSvc, (c) => handleImCallback(c, 'POST'));
}
