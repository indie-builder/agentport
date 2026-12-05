import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { HonoAdapter } from '@bull-board/hono';
import { type Context, Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import type { AppContext, HttpEnv } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { getQueues } from '../../queue/catalog.js';

const BASE = '/api/ops/queues';
export function registerOpsQueuesHttp(app: Hono<HttpEnv>, ctx: AppContext): void {
  let board: Hono<HttpEnv> | undefined;
  const handle = (c: Context<HttpEnv>) => {
    if (!board) {
      const serverAdapter = new HonoAdapter(serveStatic).setBasePath(BASE);
      const qs = getQueues(ctx.config.REDIS_URL, ctx.config.NODE_ENV);
      createBullBoard({
        queues: qs.map((q) => new BullMQAdapter(q, { readOnlyMode: true })),
        serverAdapter,
      });
      const errH = (e: Error) => {
        throw e;
      };
      board = new Hono<HttpEnv>({ strict: false })
        .onError(errH)
        .route(BASE, serverAdapter.registerPlugin());
    }
    return board.fetch(c.req.raw, c.env);
  };
  const check = access({ kind: 'permission', permissionId: 'operations.read' });
  app.all(BASE, check, handle);
  app.all(`${BASE}/*`, check, handle);
}
