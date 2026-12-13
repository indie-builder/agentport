import { serveStatic } from '@hono/bun';
import { type Context, Hono } from 'hono';

import type { AppContext, HttpEnv } from '../../http/context.js';
import { access } from '../../http/middleware.js';
import { getQueues } from '../../queue/catalog.js';

const BASE = '/api/ops/queues';
export function registerOpsQueuesHttp(app: Hono<HttpEnv>, ctx: AppContext): void {
  let boardPromise: Promise<Hono<HttpEnv>> | undefined;
  const loadBoard = () =>
    (boardPromise ??= (async () => {
      const [{ createBullBoard }, { BullMQAdapter }, { HonoAdapter }] = await Promise.all([
        import('@bull-board/api'),
        import('@bull-board/api/bullMQAdapter'),
        import('@bull-board/hono'),
      ]);
      const serverAdapter = new HonoAdapter(serveStatic).setBasePath(BASE);
      const qs = getQueues(ctx.config.REDIS_URL, ctx.config.NODE_ENV);
      createBullBoard({
        queues: qs.map((q) => new BullMQAdapter(q, { readOnlyMode: true })),
        serverAdapter,
      });
      const errH = (e: Error) => {
        throw e;
      };
      return new Hono<HttpEnv>({ strict: false }).onError(errH).route(BASE, serverAdapter.registerPlugin());
    })().catch((err) => {
      boardPromise = undefined;
      throw err;
    }));
  const handle = async (c: Context<HttpEnv>) => (await loadBoard()).fetch(c.req.raw, c.env);
  const check = access({ kind: 'permission', permissionId: 'operations.read' });
  app.all(BASE, check, handle);
  app.all(`${BASE}/*`, check, handle);
}
