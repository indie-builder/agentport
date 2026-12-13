import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { installProcessGuards, setUnifiedMode } from '@agentport/core';
import type { Database, DatabaseClient } from '@agentport/db';
import * as Bun from 'bun';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { mountWebDist } from './http/static.js';
import { startChannelWakeSweeper } from './modules/channels/wakes.js';
import { closeProducer, getQueue } from './queue/producer.js';

export interface StartApiServerOptions {
  db?: Database | undefined;
  client?: DatabaseClient | undefined;
  unified?: boolean | undefined;
  registerSignalHandlers?: boolean | undefined;
}

export interface ApiServerHandle {
  server: Bun.Server<undefined>;
  close: () => Promise<number>;
}

export async function startApiServer(opts: StartApiServerOptions = {}): Promise<ApiServerHandle> {
  if (opts.unified !== undefined) setUnifiedMode(opts.unified);
  const config = loadConfig();
  let server: Bun.Server<undefined> | undefined;
  const runtime = await buildApp(config, {
    timeout: (req, sec) => server?.timeout(req, sec),
    ...(opts.db ? { db: opts.db } : {}),
    ...(opts.client ? { client: opts.client } : {}),
  });
  if (opts.registerSignalHandlers) installProcessGuards(runtime.log);

  const stopChannelWakeSweeper = startChannelWakeSweeper({
    db: runtime.db,
    log: runtime.log,
    queue: getQueue(),
    workspacesDir: config.WORKSPACES_DIR,
    anthropicBaseUrl: config.ANTHROPIC_BASE_URL,
  });

  try {
    const { app } = runtime;
    const webDist = config.WEB_DIST ? resolve(config.WEB_DIST) : undefined;
    if (webDist && existsSync(webDist)) {
      mountWebDist(app, webDist);
    }

    server = Bun.serve({
      port: config.PORT,
      hostname: '0.0.0.0',
      idleTimeout: 0,
      fetch: (request, s) => {
        const remoteAddress = s.requestIP(request)?.address;
        return app.fetch(request, remoteAddress === undefined ? {} : { remoteAddress });
      },
    });
    runtime.log.info({ port: server.port, unified: Boolean(opts.unified) }, 'server listening');
  } catch (err) {
    await stopChannelWakeSweeper().catch(() => undefined);
    await closeProducer().catch(() => undefined);
    await runtime.close().catch(() => undefined);
    throw err;
  }

  const boundServer = server;
  let closingPromise: Promise<number> | undefined;
  const close = (): Promise<number> => {
    closingPromise ??= (async () => {
      const closing = boundServer.stop(false);
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        closing,
        new Promise<void>((r) => {
          grace = setTimeout(() => void boundServer.stop(true).then(r), 10_000);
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
      return code;
    })();
    return closingPromise;
  };

  if (opts.registerSignalHandlers) {
    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      runtime.log.info({ signal }, 'shutting down');
      void close().then((code) => process.exit(code));
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }

  return { server: boundServer, close };
}

if (import.meta.main) {
  await startApiServer({ registerSignalHandlers: true });
}
