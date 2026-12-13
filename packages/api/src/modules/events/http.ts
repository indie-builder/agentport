import * as S from '@agentport/shared';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

import { requireUser } from '../../http/access.js';
import * as H from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { beginSse } from '../../http/sse.js';
import { subscribeUserEvents } from '../../queue/producer.js';
import type { UserEventListener } from '../../queue/user-events.js';

export interface EventsHttpOptions {
  subscribe?:
    ((businessId: string, listener: UserEventListener) => { ready: Promise<void>; close(): void }) | undefined;
  heartbeatMs?: number | undefined;
}

export function registerEventsHttp(
  app: Hono<H.HttpEnv>,
  deps: H.NativeHttpDependencies,
  opts?: EventsHttpOptions,
): void {
  const subscribe = opts?.subscribe ?? subscribeUserEvents;
  const heartbeatMs = opts?.heartbeatMs ?? S.USER_EVENTS_HEARTBEAT_MS;

  app.get('/api/events/stream', access({ kind: 'authenticated' }), (c) => {
    const ctx = H.requestContext(c);
    const user = requireUser(ctx);
    const signal = c.req.raw.signal;
    beginSse(c, deps.timeout);

    const res = streamSSE(c, async (stream) => {
      const { promise: ended, resolve: done } = Promise.withResolvers<void>();
      let closed = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let sub: { ready: Promise<void>; close(): void } | undefined;
      let writeChain = Promise.resolve();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeatTimer);
        signal.removeEventListener('abort', cleanup);
        sub?.close();
        done();
      };

      const finish = () => {
        cleanup();
        void stream.close();
      };

      stream.onAbort(cleanup);
      if (signal.aborted) return finish();
      signal.addEventListener('abort', cleanup, { once: true });

      const enqueueWrite = (fn: () => Promise<unknown>) => {
        writeChain = writeChain
          .then(async () => {
            if (closed || stream.aborted || stream.closed) return;
            await fn();
          })
          .catch(() => finish());
      };

      await stream.write('retry: 3000\n\n').catch(() => finish());
      if (closed) return;

      sub = subscribe(user.businessId, (event) => {
        if (closed) return;
        enqueueWrite(() => stream.writeSSE({ event: event.type, data: JSON.stringify(event) }));
      });

      try {
        await sub.ready;
      } catch (err) {
        ctx.log.warn({ err, businessId: user.businessId }, 'user events subscribe failed');
        return finish();
      }
      if (closed) return;

      if (heartbeatMs > 0) {
        let pingInFlight = false;
        heartbeatTimer = setInterval(() => {
          if (closed || pingInFlight) return;
          if (stream.aborted || stream.closed) return finish();
          pingInFlight = true;
          enqueueWrite(async () => {
            try {
              await stream.write(': ping\n\n');
            } finally {
              pingInFlight = false;
            }
          });
        }, heartbeatMs);
      }

      await ended;
    });

    res.headers.set('content-type', 'text/event-stream; charset=utf-8');
    res.headers.set('cache-control', 'no-cache, no-transform');
    res.headers.set('x-accel-buffering', 'no');
    return res;
  });
}
