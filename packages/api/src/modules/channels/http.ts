import { fail, readChannelAttachment } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';
import type { Hono } from 'hono';
import { type SSEStreamingApi, streamSSE } from 'hono/streaming';
import { z } from 'zod';

import { requireUser } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import * as H from '../../http/context.js';
import * as E from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/sse.js';
import { safeMediaType } from '../../lib/outputs.js';
import { subscribeChannel } from '../../queue/producer.js';
import { ATTACHMENT_MISSING_MESSAGE, sendAttachmentFile } from '../chat/access.js';
import { openSse, relayRunEvents } from '../runs/stream.js';
import { auditChRead, readChOutput, sub } from './helpers.js';

const ch = repo.channels;
const [BATCH, POLL_MS, FALLBACK_MS] = [200, 3000, 30_000];
const authOnly = access({ kind: 'authenticated' });
const idStr = z.string().min(1);
const p2 = z.object({ id: idStr, runId: idStr });
const eventsReq = z.object({ params: S.idParams, query: S.channelEventsQuerySchema });
const runReq = z.object({ params: p2 });
const outputReq = z.object({ params: p2, query: z.object({ path: S.outputPathSchema }) });
const attachReq = z.object({
  params: z.object({ id: idStr, messageId: idStr, attachmentId: idStr }),
});
const writeEv = (s: SSEStreamingApi, ev: S.ChannelEvent, id?: string) =>
  s.writeSSE({ ...(id !== undefined && { id }), data: JSON.stringify(ev) });
const parseCur = (raw: string | undefined) => {
  const v = raw?.trim() ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(v) && v >= 0 ? v : undefined;
};

async function streamChannelEvents(
  stream: SSEStreamingApi,
  signal: AbortSignal,
  { db, log }: H.RequestContext,
  id: string,
  subj: { businessId: string },
  cur: number,
  items: repo.channels.ChannelMessageRow[],
  streamCursor: string,
) {
  const s = await openSse(stream, signal);
  let [pollMs, polling, tail] = [FALLBACK_MS, false, Promise.resolve()];
  const canRead = () => ch.getChannelReadAccess(db, subj, id);
  const die = (msg: string, err: unknown) => {
    log.error({ err, channelId: id }, msg);
    s.finish();
  };
  const lost = () => {
    const message = '当前账户已无权读取该频道，已停止接收。';
    return writeEv(stream, { type: 'error', code: 'FORBIDDEN', message }).finally(s.finish);
  };
  const send = async (rows: repo.channels.ChannelMessageRow[]) => {
    if (s.closed || rows.length === 0) return;
    const ok = await canRead();
    if (s.closed) return;
    if (!ok) return lost();
    for (const row of rows) {
      if (s.closed) return;
      const m = ch.toChannelMessage(row);
      cur = m.seq;
      await writeEv(stream, S.channelMessageCreatedEvent(id, m), String(m.seq));
    }
  };
  const catchUp = async () => {
    for (;;) {
      if (s.closed) return;
      const onErr = (err: unknown) => {
        log.warn({ err, channelId: id }, 'channel sse catch-up failed');
        return null;
      };
      const p = await ch.listMessages(db, subj, id, { after: cur, limit: BATCH }).catch(onErr);
      if (!p || s.closed) return;
      if (p.kind === 'not_found') return lost();
      if (!p.items.length) return;
      try {
        await send(p.items);
      } catch (err) {
        return die('channel sse write failed', err);
      }
      if (p.items.length < BATCH) return;
    }
  };
  const enq = () => {
    tail = tail.then(catchUp, catchUp);
    return tail;
  };
  try {
    await send(items);
    if (items.length === BATCH) await catchUp();
  } catch (err) {
    return die('channel sse history failed', err);
  }
  if (s.closed) return;
  const sched = () => {
    if (s.closed) return;
    polling = true;
    const step = () => {
      s.timer = undefined;
      void enq().finally(sched);
    };
    s.timer = setTimeout(step, pollMs);
  };
  const poll = (ms: number) => {
    if (s.closed || (s.timer && pollMs === ms)) return;
    pollMs = ms;
    if (s.timer) {
      clearTimeout(s.timer);
      s.timer = undefined;
      return sched();
    }
    if (!polling) sched();
  };
  const onEv = async (ev: S.ChannelEvent) => {
    if (s.closed) return;
    if (ev.type === 'error') {
      if (ev.message === S.SERVER_SHUTDOWN_MESSAGE) return s.finish();
      log.warn({ channelId: id }, 'channel redis subscription ended; DB polling continues');
      return poll(POLL_MS);
    }
    await enq();
    if (s.closed || ev.type === 'message.created') return;
    if (!(await canRead())) return s.closed ? undefined : lost();
    if (!s.closed) await writeEv(stream, ev).catch((err) => die('channel sse write failed', err));
  };
  try {
    s.sub = await subscribeChannel(id, onEv, s.subAbort.signal, streamCursor);
  } catch (err) {
    log.warn({ err, channelId: id }, 'channel sse subscribe failed; DB polling continues');
    poll(POLL_MS);
    return s.ended;
  }
  if (s.closed) s.sub.close();
  else {
    void enq();
    poll(FALLBACK_MS);
  }
  await s.ended;
}

export function registerChannelsHttp(app: Hono<H.HttpEnv>, deps: H.NativeHttpDependencies): void {
  app.on('POST', '/api/channels/:id/messages', requestBodyLimit(S.ATTACHMENT_LIMITS.bodyBytes));
  app.get('/api/channels/:id/events', authOnly, async (c) => {
    const [ctx, { params: p, query: q }] = [H.requestContext(c), H.parseRequest(c, eventsReq)];
    const subj = sub(ctx);
    const acc = await ch.getChannelReadAccess(ctx.db, subj, p.id);
    if (!acc) fail('NOT_FOUND', E.CHANNEL_NOT_FOUND_MESSAGE);
    if (q.after > acc.maxSeq) fail('INVALID_INPUT', '事件游标超过频道当前消息序号');
    const rawLastEventId = c.req.header('Last-Event-ID');
    const lastId = parseCur(rawLastEventId);
    const cur = lastId === undefined ? q.after : Math.min(Math.max(q.after, lastId), acc.maxSeq);
    const streamCursor = rawLastEventId !== undefined && S.isRedisStreamId(rawLastEventId) ? rawLastEventId : '$';
    const init = await ch.listMessages(ctx.db, subj, p.id, { after: cur, limit: BATCH });
    if (init.kind === 'not_found') fail('NOT_FOUND', E.CHANNEL_NOT_FOUND_MESSAGE);
    await auditChRead(ctx, { id: p.id, createdBy: init.createdBy });
    beginSse(c, deps.timeout);
    const sig = c.req.raw.signal;
    return streamSSE(c, (s) => streamChannelEvents(s, sig, ctx, p.id, subj, cur, init.items, streamCursor));
  });
  app.get('/api/channels/:id/runs/:runId/events', authOnly, async (c) => {
    const [ctx, { id, runId }] = [H.requestContext(c), H.parseRequest(c, runReq).params];
    const uid = requireUser(ctx).businessId;
    const load = () => ch.getChannelRunForMember(ctx.db, uid, id, runId);
    const found = await load();
    if (!found) fail('NOT_FOUND', E.RUN_NOT_IN_CHANNEL_MESSAGE);
    beginSse(c, deps.timeout);
    const loadRes = async () => {
      const r = await load();
      return r ? { kind: 'run' as const, run: r.run } : { kind: 'unavailable' as const, reason: 'missing' as const };
    };
    const okG = (r: unknown) => (r ? ('ok' as const) : ('forbidden' as const));
    const guard = () => load().then(okG, () => 'error' as const);
    const unavailableMsg = () => '运行记录已不存在，或当前账户已无权读取该频道运行，已停止接收。';
    const domain = { load: loadRes, guard, unavailableMsg, prefix: 'channel run sse' };
    const lastEventId = c.req.header('last-event-id');
    const o = { signal: c.req.raw.signal, runId, initialRun: found.run, log: ctx.log, domain, lastEventId };
    return streamSSE(c, (stream) => relayRunEvents({ ...o, stream }));
  });
  app.get('/api/channels/:id/runs/:runId/outputs/download', authOnly, async (c) => {
    const { params: p, query: q } = H.parseRequest(c, outputReq);
    const { file, data } = await readChOutput(H.requestContext(c), p, q.path);
    return attachmentResponse(new Uint8Array(data), file.path, safeMediaType(file.mediaType));
  });
  const attPath = '/api/channels/:id/messages/:messageId/attachments/:attachmentId/download';
  app.get(attPath, authOnly, async (c) => {
    const ctx = H.requestContext(c);
    const { id: channelId, messageId, attachmentId } = H.parseRequest(c, attachReq).params;
    const uid = requireUser(ctx).businessId;
    const msg = await ch.getMessageForMember(ctx.db, uid, channelId, messageId);
    const attachment = msg?.attachments?.find((a) => a.id === attachmentId);
    if (!attachment) fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
    const opt = { root: ctx.config.WORKSPACES_DIR, channelId, messageId, attachment };
    return sendAttachmentFile(() => readChannelAttachment(opt));
  });
}
