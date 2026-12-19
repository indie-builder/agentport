import { fail } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import { type Database, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';

import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import { INVALID_JSON_BODY_MESSAGE, SERVICE_UNAVAILABLE_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { buildEmbedCspHeader } from '../../http/security.js';
import { beginSse } from '../../http/sse.js';
import { subscribeRun } from '../../queue/producer.js';
import { defineLuaScript, evalLua, getSharedRedis } from '../../redis/client.js';
import { startRun } from '../chat/use-cases.js';
import { openSse } from '../runs/stream.js';
import { loadPrincipal } from './auth.js';

const EMBED_BODY_LIMIT = 128 * 1024;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const WILDCARD_ORIGIN_RE = /^(https?):\/\/\*\.([a-z0-9.-]+)(?::(\d+))?$/i;
const HOST_PATTERN_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d+)?$/i;

const embedChatBodySchema = z.strictObject({
  message: z.string({ error: '请输入消息' }).trim().min(1, '请输入消息').max(16_000, '消息不能超过 16000 个字符'),
  visitorId: z.string().trim().min(1).max(128).optional(),
  conversationId: S.typeIdSchema('conversation').optional(),
});

const SLIDING_WINDOW_LUA = defineLuaScript(`local now = tonumber(ARGV[1])
local member = ARGV[2]
local min_win = tonumber(ARGV[3])
local min_limit = tonumber(ARGV[4])
local day_win = tonumber(ARGV[5])
local day_limit = tonumber(ARGV[6])

redis.call("ZREMRANGEBYSCORE", KEYS[1], 0, now - min_win)
redis.call("ZREMRANGEBYSCORE", KEYS[2], 0, now - day_win)

local min_count = redis.call("ZCARD", KEYS[1])
if min_count >= min_limit then
  local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
  local reset_ms = min_win
  if oldest[2] then
    reset_ms = math.max(1000, (tonumber(oldest[2]) + min_win) - now)
  end
  return { 0, 1, reset_ms }
end

local day_count = redis.call("ZCARD", KEYS[2])
if day_count >= day_limit then
  local oldest = redis.call("ZRANGE", KEYS[2], 0, 0, "WITHSCORES")
  local reset_ms = day_win
  if oldest[2] then
    reset_ms = math.max(1000, (tonumber(oldest[2]) + day_win) - now)
  end
  return { 0, 2, reset_ms }
end

redis.call("ZADD", KEYS[1], now, member)
redis.call("PEXPIRE", KEYS[1], min_win)
redis.call("ZADD", KEYS[2], now, member)
redis.call("PEXPIRE", KEYS[2], day_win)
return { 1, 0, 0 }`);

export function normalizeAllowedOrigins(rawOrigins: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawOrigins) {
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    if (/[\s;,'"\p{Cc}]/u.test(trimmed)) {
      fail('INVALID_INPUT', `不合法的来源域名：${raw}`, { path: '/body/allowedOrigins' });
    }
    let normalized: string;
    if (trimmed === '*') {
      normalized = '*';
    } else if (WILDCARD_ORIGIN_RE.test(trimmed)) {
      normalized = trimmed.toLowerCase();
    } else if (/^https?:\/\//i.test(trimmed)) {
      let url: URL;
      try {
        url = new URL(trimmed);
      } catch {
        fail('INVALID_INPUT', `不合法的来源 URL：${raw}`, { path: '/body/allowedOrigins' });
      }
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
        fail('INVALID_INPUT', `不合法的来源 URL：${raw}`, { path: '/body/allowedOrigins' });
      }
      normalized = url.origin.toLowerCase();
    } else if (HOST_PATTERN_RE.test(trimmed)) {
      normalized = trimmed.toLowerCase();
    } else {
      fail('INVALID_INPUT', `不合法的来源域名：${raw}`, { path: '/body/allowedOrigins' });
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function parseCandidateOrigin(raw: string | null): URL | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

function originMatchesRule(candidate: URL, rule: string): boolean {
  const r = rule.trim().toLowerCase().replace(/\/+$/, '');
  if (!r) return false;
  if (r === '*') return true;

  const wild = WILDCARD_ORIGIN_RE.exec(r);
  if (wild) {
    const [, proto, domain, port] = wild;
    if (candidate.protocol !== `${proto}:`) return false;
    if (port !== undefined && candidate.port !== port) return false;
    const host = candidate.hostname.toLowerCase();
    return domain !== undefined && (host === domain || host.endsWith(`.${domain}`));
  }

  if (r.startsWith('http://') || r.startsWith('https://')) {
    try {
      return candidate.origin.toLowerCase() === new URL(r).origin.toLowerCase();
    } catch {
      return false;
    }
  }

  const hostLower = candidate.hostname.toLowerCase();
  const hostWithPort = candidate.host.toLowerCase();
  if (r.startsWith('*.')) {
    const rest = r.slice(2);
    const colon = rest.lastIndexOf(':');
    const [suffix, requiredPort] = colon > 0 ? [rest.slice(0, colon), rest.slice(colon + 1)] : [rest, undefined];
    if (requiredPort !== undefined && candidate.port !== requiredPort) return false;
    return hostLower === suffix || hostLower.endsWith(`.${suffix}`);
  }
  return hostWithPort === r || hostLower === r;
}

export interface EmbedOriginCheckResult {
  allowed: boolean;
  corsAllowOrigin: string | null;
  cspHeader: string;
}

export function checkEmbedOrigin(
  allowedOrigins: readonly string[],
  originHeader: string | null,
  refererHeader: string | null,
  selfOrigins: readonly string[] = [],
): EmbedOriginCheckResult {
  const reqOrigin = parseCandidateOrigin(originHeader);
  const cspHeader = buildEmbedCspHeader(allowedOrigins);
  if (allowedOrigins.length === 0) {
    return {
      allowed: true,
      corsAllowOrigin: reqOrigin ? reqOrigin.origin : '*',
      cspHeader,
    };
  }

  const candidate = reqOrigin ?? parseCandidateOrigin(refererHeader);
  if (!candidate) return { allowed: false, corsAllowOrigin: null, cspHeader };

  const candOriginLower = candidate.origin.toLowerCase();
  const isSelfOrigin = selfOrigins.some((o) => o.toLowerCase() === candOriginLower);
  if (isSelfOrigin) {
    return {
      allowed: true,
      corsAllowOrigin: reqOrigin ? candidate.origin : null,
      cspHeader,
    };
  }

  const matched = allowedOrigins.some((rule) => originMatchesRule(candidate, rule));
  return {
    allowed: matched,
    corsAllowOrigin: matched ? candidate.origin : null,
    cspHeader,
  };
}

export type EmbedRateLimitResult =
  { allowed: true } | { allowed: false; limitKind: 'minute' | 'day'; retryAfterSeconds: number };

export async function checkEmbedRateLimit(input: {
  redisUrl: string;
  channelId: string;
  clientIp: string;
  perMinute: number;
  perDay: number;
  nowMs?: number;
  evalScript?: (keys: readonly string[], args: readonly string[]) => Promise<unknown>;
}): Promise<EmbedRateLimitResult> {
  const now = input.nowMs ?? Date.now();
  const ip = input.clientIp || 'unknown';
  const keys = [`embed:rl:min:${input.channelId}:${ip}`, `embed:rl:day:${input.channelId}:${ip}`];
  const member = `${now}:${crypto.randomUUID()}`;
  const args = [String(now), member, String(MINUTE_MS), String(input.perMinute), String(DAY_MS), String(input.perDay)];

  let raw: unknown;
  try {
    if (input.evalScript) {
      raw = await input.evalScript(keys, args);
    } else {
      const client = await getSharedRedis(input.redisUrl);
      raw = await evalLua(client, SLIDING_WINDOW_LUA, keys, args);
    }
  } catch (cause) {
    fail('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { cause, retryable: true });
  }

  if (!Array.isArray(raw) || raw.length < 3) {
    fail('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE_MESSAGE, { retryable: true });
  }
  const [allowedFlag, kindFlag, resetMs] = [Number(raw[0]), Number(raw[1]), Number(raw[2])];
  if (allowedFlag === 1) return { allowed: true };
  return {
    allowed: false,
    limitKind: kindFlag === 2 ? 'day' : 'minute',
    retryAfterSeconds: Math.max(1, Math.ceil(resetMs / 1000)),
  };
}

export async function assertEmbedConversationOwnership(
  db: Database,
  input: { conversationId: string; channelId: string; visitorId?: string | undefined },
): Promise<void> {
  const ar = schema.agentRuns;
  const [existing] = await db
    .select({ metadata: ar.metadata })
    .from(ar)
    .where(
      and(eq(ar.conversationId, input.conversationId), sql`${ar.metadata} ->> 'embedChannelId' = ${input.channelId}`),
    )
    .orderBy(desc(ar.createdAt), desc(ar.id))
    .limit(1);
  if (!existing) {
    fail('NOT_FOUND', '嵌入对话会话不存在或不属于当前渠道');
  }
  const boundVisitor = existing.metadata.visitorId;
  if (boundVisitor !== undefined && input.visitorId !== boundVisitor) {
    fail('FORBIDDEN', '无权继续该访客会话');
  }
}

function applyEmbedHeaders(ctx: H.RequestContext, originCheck: EmbedOriginCheckResult): void {
  ctx.responseHeaders.set('Content-Security-Policy', originCheck.cspHeader);
  ctx.responseHeaders.set('Vary', 'Origin');
  if (originCheck.corsAllowOrigin) {
    ctx.responseHeaders.set('Access-Control-Allow-Origin', originCheck.corsAllowOrigin);
    ctx.responseHeaders.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    ctx.responseHeaders.set('Access-Control-Allow-Headers', 'Content-Type');
  }
}

function selfOriginsFor(ctx: H.RequestContext): string[] {
  const origins: string[] = [];
  for (const raw of [ctx.request.url, ctx.config.SELF_URL]) {
    const parsed = parseCandidateOrigin(raw ?? null);
    if (parsed && !origins.includes(parsed.origin)) origins.push(parsed.origin);
  }
  return origins;
}

export function extractPublicEmbedCitations(raw: string): Array<{
  title: string;
  heading?: string | null;
  quote?: string;
  sourceUrl?: string | null;
}> {
  if (!raw.includes('"hits"') && !raw.includes('"citations"')) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return [];
    const list = Array.isArray(parsed.hits) ? parsed.hits : Array.isArray(parsed.citations) ? parsed.citations : [];
    const out: Array<{
      title: string;
      heading?: string | null;
      quote?: string;
      sourceUrl?: string | null;
    }> = [];
    for (const item of list) {
      if (!isRecord(item) || typeof item.title !== 'string') continue;
      out.push({
        title: item.title,
        ...(typeof item.heading === 'string' || item.heading === null ? { heading: item.heading } : {}),
        ...(typeof item.quote === 'string' ? { quote: item.quote.slice(0, 240) } : {}),
        ...(typeof item.sourceUrl === 'string' || item.sourceUrl === null ? { sourceUrl: item.sourceUrl } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function registerEmbedHttp(app: Hono<H.HttpEnv>, deps: H.NativeHttpDependencies): void {
  const embedSvc = access({
    kind: 'service',
    boundary: 'share-token',
    reason: 'public embed widget authenticates with the embed channel public token',
  });
  const bodyLimit = requestBodyLimit(EMBED_BODY_LIMIT);

  async function resolveChannelAndOrigin(c: H.HttpContext) {
    const ctx = H.requestContext(c);
    const token = c.req.param('token')?.trim() ?? '';
    if (!token) fail('NOT_FOUND', '嵌入渠道不存在或已停用');
    const channel = await repo.embedChannels.findEmbedChannelByPublicToken(ctx.db, token);
    if (!channel?.enabled) fail('NOT_FOUND', '嵌入渠道不存在或已停用');
    const originCheck = checkEmbedOrigin(
      channel.allowedOrigins,
      c.req.header('origin') ?? null,
      c.req.header('referer') ?? null,
      selfOriginsFor(ctx),
    );
    applyEmbedHeaders(ctx, originCheck);
    if (!originCheck.allowed) fail('FORBIDDEN', '当前页面来源不在嵌入渠道允许的域名白名单中');
    return { ctx, channel };
  }

  app.options('/api/embed/:token/*', embedSvc, async (c) => {
    await resolveChannelAndOrigin(c);
    return c.body(null, 204);
  });

  app.get('/api/embed/:token/config', embedSvc, async (c) => {
    await H.requestContext(c).limit(60, 'embed:config');
    const { ctx, channel } = await resolveChannelAndOrigin(c);
    const agent = await repo.agents.getAgent(ctx.db, channel.agentId);
    if (!agent?.enabled || repo.agents.isAgentInactive(agent)) {
      fail('NOT_FOUND', '嵌入渠道关联的智能体不可用');
    }
    ctx.responseHeaders.set('cache-control', 'no-store');
    return c.json({
      name: channel.name,
      welcomeMessage: channel.welcomeMessage,
      theme: channel.theme,
      agentName: agent.name,
      agentDescription: agent.description,
    });
  });

  app.post('/api/embed/:token/chat', bodyLimit, embedSvc, async (c) => {
    const { ctx, channel } = await resolveChannelAndOrigin(c);
    const rl = await checkEmbedRateLimit({
      redisUrl: ctx.config.REDIS_URL,
      channelId: channel.id,
      clientIp: ctx.remoteAddress,
      perMinute: channel.rateLimitPerMinute,
      perDay: channel.rateLimitPerDay,
    });
    if (!rl.allowed) {
      ctx.responseHeaders.set('Retry-After', String(rl.retryAfterSeconds));
      fail('RATE_LIMITED', rl.limitKind === 'day' ? '今日对话次数已达上限，请明天再试' : '请求过于频繁，请稍后再试', {
        retryable: true,
      });
    }

    const rawBody = await c.req.json().catch(() => fail('INVALID_INPUT', INVALID_JSON_BODY_MESSAGE));
    const parsed = embedChatBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      fail('INVALID_INPUT', parsed.error.issues[0]?.message ?? '请求参数不合法');
    }
    const { message, visitorId, conversationId: requestedConversationId } = parsed.data;

    if (requestedConversationId !== undefined) {
      await assertEmbedConversationOwnership(ctx.db, {
        conversationId: requestedConversationId,
        channelId: channel.id,
        visitorId,
      });
    }

    const agent = await repo.agents.getAgent(ctx.db, channel.agentId);
    if (!agent?.enabled || repo.agents.isAgentInactive(agent)) {
      fail('NOT_FOUND', '嵌入渠道关联的智能体不可用');
    }

    const principal = await loadPrincipal(ctx, channel.createdBy, '嵌入渠道所属账户不可用');
    const started = await startRun(
      principal,
      {
        agentId: channel.agentId,
        message,
        ...(requestedConversationId !== undefined && { conversationId: requestedConversationId }),
      },
      ctx,
      {
        trigger: 'event',
        auditInput: { embedChannelId: channel.id, visitorId: visitorId ?? null },
        metadata: {
          embedChannelId: channel.id,
          ...(visitorId !== undefined && { visitorId }),
        },
      },
    );
    if (!started) fail('INTERNAL_ERROR', '对话创建失败');
    const { runId, conversationId } = started;

    beginSse(c, deps.timeout);
    return streamSSE(c, async (stream) => {
      const s = await openSse(stream, c.req.raw.signal, S.SSE_HEARTBEAT_MS);
      if (s.closed) return;
      const streamedBlocks = new Set<string>();
      const writeEvent = async (event: string, data: Record<string, unknown>) => {
        if (s.closed) return;
        try {
          await stream.writeSSE({ event, data: JSON.stringify(data) });
        } catch {
          s.finish();
        }
      };

      await writeEvent('meta', { runId, conversationId });
      try {
        s.sub = await subscribeRun(
          runId,
          async (ev) => {
            if (s.closed) return;
            if (ev.type === 'text_delta' && !ev.parentToolUseId) {
              const blockKey = ev.streamBlockId ?? String(ev.blockIndex ?? 0);
              streamedBlocks.add(blockKey);
              await writeEvent('delta', { text: ev.text });
              return;
            }
            if (ev.type === 'assistant_text' && !ev.parentToolUseId) {
              const blockKey = ev.streamBlockId ?? String(ev.blockIndex ?? 0);
              if (!streamedBlocks.has(blockKey) && ev.text) {
                await writeEvent('delta', { text: ev.text });
              }
              return;
            }
            if (ev.type === 'tool_result') {
              const citations = extractPublicEmbedCitations(ev.content);
              if (citations.length > 0) await writeEvent('citations', { citations });
              return;
            }
            if (ev.type === 'run_finished') {
              if (ev.status === 'succeeded') {
                await writeEvent('done', { runId, conversationId, status: ev.status });
              } else {
                const publicMsg =
                  ev.status === 'cancelled'
                    ? '本次对话已取消'
                    : ev.status === 'timeout'
                      ? '本次对话响应超时，请稍后重试'
                      : '本次对话执行失败，请稍后重试';
                await writeEvent('error', { message: publicMsg });
              }
              s.finish();
              return;
            }
            if (ev.type === 'error' || ev.type === 'run_unavailable') {
              await writeEvent('error', { message: '对话连接不可用，请稍后重试' });
              s.finish();
            }
          },
          s.subAbort.signal,
        );
        if (s.closed) {
          s.sub.close();
          return;
        }
        await s.ended;
      } catch (err) {
        ctx.log.warn({ err, runId, channelId: channel.id }, 'embed chat stream failed');
        await writeEvent('error', { message: '流式连接中断，请重试' });
        s.finish();
      }
    });
  });
}
