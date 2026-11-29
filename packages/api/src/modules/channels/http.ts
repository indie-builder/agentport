import { fail, readChannelAttachment } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  ATTACHMENT_LIMITS,
  type ChannelEvent,
  channelEventsQuerySchema,
  channelMessageCreatedEvent,
  idParams,
  outputPathSchema,
  SERVER_SHUTDOWN_MESSAGE,
} from '@agentport/shared';
import type { Hono } from 'hono';
import { type SSEStreamingApi, streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { requireUser } from '../../http/access.js';
import { attachmentResponse } from '../../http/attachment.js';
import { requestBodyLimit } from '../../http/body-limit.js';
import type { HttpEnv, NativeHttpDependencies } from '../../http/context.js';
import { parseRequest, requestContext } from '../../http/context.js';
import {
  CHANNEL_NOT_FOUND_MESSAGE,
  isAppError,
  RUN_NOT_IN_CHANNEL_MESSAGE,
} from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/route-helpers.js';
import { safeMediaType } from '../../lib/outputs.js';
import { type RunSubscription, subscribeChannel } from '../../queue/producer.js';
import { ATTACHMENT_MISSING_MESSAGE } from '../chat/use-cases.js';
import { relayRunEvents, writeChatEvent } from '../runs/stream.js';
import { auditChannelRead, channelSubject, readChannelRunOutput } from './runtime.js';

const SSE_BATCH = 200;
const SSE_POLL_MS = 3000;
const SSE_FALLBACK_POLL_MS = 30_000;
const writeEvent = (stream: SSEStreamingApi, event: ChannelEvent, id?: string) =>
  stream.writeSSE({ ...(id === undefined ? {} : { id }), data: JSON.stringify(event) });

function parseEventCursor(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function registerChannelsHttp(app: Hono<HttpEnv>, deps: NativeHttpDependencies): void {
  const auth = access({ kind: 'authenticated' });
  app.on('POST', '/api/channels/:id/messages', requestBodyLimit(ATTACHMENT_LIMITS.bodyBytes));

  app.get('/api/channels/:id/events', auth, async (c) => {
    const context = requestContext(c);
    const input = parseRequest(c, z.object({ params: idParams, query: channelEventsQuerySchema }));
    const { id } = input.params;
    const subject = channelSubject(context);
    const readAccess = await repo.channels.getChannelReadAccess(context.db, subject, id);
    if (!readAccess) return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
    if (input.query.after > readAccess.maxSeq)
      return fail('INVALID_INPUT', '事件游标超过频道当前消息序号');
    const lastEventId = parseEventCursor(c.req.header('Last-Event-ID'));
    let cursor =
      lastEventId === undefined
        ? input.query.after
        : Math.min(Math.max(input.query.after, lastEventId), readAccess.maxSeq);
    const initial = await repo.channels.listMessages(context.db, subject, id, {
      after: cursor,
      limit: SSE_BATCH,
    });
    if (initial.kind === 'not_found') return fail('NOT_FOUND', CHANNEL_NOT_FOUND_MESSAGE);
    await auditChannelRead(context, { id, createdBy: initial.createdBy });
    beginSse(c, deps.timeout);
    return streamSSE(c, async (stream) => {
      await stream.write('retry: 3000\n\n');
      let resolveClosed!: () => void;
      const ended = new Promise<void>((r) => {
        resolveClosed = r;
      });
      let closed = false;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      const subscriptionAbort = new AbortController();
      let subscription: RunSubscription | undefined;
      let catchUpTail = Promise.resolve();
      const cleanup = () => {
        if (closed) return;
        closed = true;
        resolveClosed();
        c.req.raw.signal.removeEventListener('abort', cleanup);
        if (pollTimer !== undefined) clearTimeout(pollTimer);
        subscriptionAbort.abort();
        subscription?.close();
      };
      const finish = () => {
        cleanup();
        void stream.close();
      };
      const hasAccess = () => repo.channels.getChannelReadAccess(context.db, subject, id);
      const lostAccess = async () => {
        try {
          await writeEvent(stream, {
            type: 'error',
            code: 'FORBIDDEN',
            message: '当前账户已无权读取该频道，已停止接收。',
          });
        } finally {
          finish();
        }
      };
      const sendMessages = async (rows: repo.channels.ChannelMessageRow[]) => {
        for (const row of rows) {
          if (closed) return;
          if (!(await hasAccess())) return closed ? undefined : lostAccess();
          if (closed) return;
          const message = repo.channels.toChannelMessage(row);
          cursor = message.seq;
          await writeEvent(stream, channelMessageCreatedEvent(id, message), String(message.seq));
        }
      };
      const catchUp = async () => {
        for (;;) {
          if (closed) return;
          let page: Awaited<ReturnType<typeof repo.channels.listMessages>>;
          try {
            page = await repo.channels.listMessages(context.db, subject, id, {
              after: cursor,
              limit: SSE_BATCH,
            });
          } catch (err) {
            context.log.warn({ err, channelId: id }, 'channel sse catch-up failed');
            return;
          }
          if (closed) return;
          if (page.kind === 'not_found') return lostAccess();
          if (page.items.length === 0) return;
          try {
            await sendMessages(page.items);
          } catch (err) {
            context.log.error({ err, channelId: id }, 'channel sse write failed');
            return finish();
          }
          if (page.items.length < SSE_BATCH) return;
        }
      };
      const enqueueCatchUp = () => (catchUpTail = catchUpTail.then(catchUp, catchUp));
      stream.onAbort(cleanup);
      if (c.req.raw.signal.aborted) cleanup();
      else c.req.raw.signal.addEventListener('abort', cleanup, { once: true });
      try {
        await sendMessages(initial.items);
        if (initial.items.length === SSE_BATCH) await catchUp();
      } catch (err) {
        context.log.error({ err, channelId: id }, 'channel sse history failed');
        return finish();
      }
      if (closed) return;
      let pollInterval = SSE_FALLBACK_POLL_MS;
      const schedulePoll = () => {
        if (closed) return;
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          void enqueueCatchUp().finally(schedulePoll);
        }, pollInterval);
      };
      const startPolling = (interval: number) => {
        if (closed || (pollTimer !== undefined && pollInterval === interval)) return;
        if (pollTimer !== undefined) clearTimeout(pollTimer);
        pollInterval = interval;
        schedulePoll();
      };
      try {
        subscription = await subscribeChannel(
          id,
          async (event) => {
            if (closed) return;
            if (event.type === 'error') {
              if (event.message === SERVER_SHUTDOWN_MESSAGE) return finish();
              context.log.warn(
                { channelId: id },
                'channel redis subscription ended; DB polling continues',
              );
              return startPolling(SSE_POLL_MS);
            }
            await enqueueCatchUp();
            if (closed || event.type === 'message.created') return;
            if (!(await hasAccess())) return closed ? undefined : lostAccess();
            if (closed) return;
            try {
              await writeEvent(stream, event);
            } catch (err) {
              context.log.error({ err, channelId: id }, 'channel sse write failed');
              finish();
            }
          },
          subscriptionAbort.signal,
        );
      } catch (err) {
        context.log.warn(
          { err, channelId: id },
          'channel sse subscribe failed; DB polling continues',
        );
        startPolling(SSE_POLL_MS);
        return ended;
      }
      if (closed) subscription.close();
      else startPolling(SSE_FALLBACK_POLL_MS);
      await ended;
    });
  });

  app.get('/api/channels/:id/runs/:runId/events', auth, async (c) => {
    const context = requestContext(c);
    const { id, runId } = parseRequest(
      c,
      z.object({ params: z.object({ id: z.string().min(1), runId: z.string().min(1) }) }),
    ).params;
    const businessId = requireUser(context).businessId;
    const loadRun = () =>
      repo.channelControl.getChannelRunForMember(context.db, businessId, id, runId);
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

  app.get(
    '/api/channels/:id/messages/:messageId/attachments/:attachmentId/download',
    auth,
    async (c) => {
      const context = requestContext(c);
      const { params } = parseRequest(
        c,
        z.object({
          params: z.object({
            id: z.string().min(1),
            messageId: z.string().min(1),
            attachmentId: z.string().min(1),
          }),
        }),
      );
      const message = await repo.channels.getMessageForMember(
        context.db,
        requireUser(context).businessId,
        params.id,
        params.messageId,
      );
      const attachment = message?.attachments?.find((item) => item.id === params.attachmentId);
      if (attachment === undefined) return fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
      try {
        const file = await readChannelAttachment({
          root: context.config.WORKSPACES_DIR,
          channelId: params.id,
          messageId: params.messageId,
          attachment,
        });
        return attachmentResponse(new Uint8Array(file.data), file.filename, file.mimeType);
      } catch (err) {
        if (isAppError(err) && err.code === 'NOT_FOUND')
          return fail('NOT_FOUND', ATTACHMENT_MISSING_MESSAGE);
        throw err;
      }
    },
  );

  app.get('/api/channels/:id/runs/:runId/outputs/download', auth, async (c) => {
    const context = requestContext(c);
    const { params, query } = parseRequest(
      c,
      z.object({
        params: z.object({ id: z.string().min(1), runId: z.string().min(1) }),
        query: z.object({ path: outputPathSchema }),
      }),
    );
    const { file, data } = await readChannelRunOutput(context, params.id, params.runId, query.path);
    return attachmentResponse(new Uint8Array(data), file.path, safeMediaType(file.mediaType));
  });
}
