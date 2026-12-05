import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { installProcessGuards } from '@agentport/core';
import * as Bun from 'bun';
import { serveStatic } from 'hono/bun';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { startChannelWakeSweeper } from './modules/channels/wakes.js';
import { closeProducer, getQueue } from './queue/producer.js';

const config = loadConfig();
const runtime = await buildApp(config, { timeout: (req, sec) => server.timeout(req, sec) });
installProcessGuards(runtime.log);
const stopChannelWakeSweeper = startChannelWakeSweeper({
  db: runtime.db,
  log: runtime.log,
  queue: getQueue(),
  workspacesDir: config.WORKSPACES_DIR,
  anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
});
const { app } = runtime;
const webDist = config.WEB_DIST ? resolve(config.WEB_DIST) : undefined;
if (webDist && existsSync(webDist)) {
  const staticOpts = [{ root: webDist }, { root: webDist, path: 'index.html' }];
  for (const opts of staticOpts) {
    app.get('*', async (c, next) =>
      /^\/(api|mcp|health)(\/|$)/.test(c.req.path) ? c.notFound() : serveStatic(opts)(c, next),
    );
  }
}

const server = Bun.serve({
  port: config.PORT,
  hostname: '0.0.0.0',
  idleTimeout: 0,
  fetch: (request, s) => {
    const remoteAddress = s.requestIP(request)?.address;
    return app.fetch(request, remoteAddress === undefined ? {} : { remoteAddress });
  },
});
runtime.log.info({ port: server.port }, 'server listening');

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  runtime.log.info({ signal }, 'shutting down');
  const closing = server.stop(false);
  let grace: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    closing,
    new Promise<void>((r) => {
      grace = setTimeout(() => void server.stop(true).then(r), 10_000);
    }),
  ]);
  clearTimeout(grace);
  await closing;
  await stopChannelWakeSweeper();
  let code = 0;
  for (const [label, fn] of [
    ['queue', closeProducer],
    ['runtime', runtime.close],
  ] as const) {
    await fn().catch((err) => {
      code = 1;
      runtime.log.error({ err }, `${label} shutdown failed`);
    });
  }
  process.exit(code);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
