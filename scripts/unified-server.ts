import { installProcessGuards, localBus, setUnifiedMode } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { createDb } from '@agentport/db';

export type AgentportRole = 'all' | 'api' | 'worker';

const VALID_ROLES = new Set<string>(['all', 'api', 'worker']);

export function parseAgentportRole(raw: string | undefined): AgentportRole {
  const normalized = raw?.trim() || 'all';
  if (VALID_ROLES.has(normalized)) return normalized as AgentportRole;
  throw new Error(`Invalid AGENTPORT_ROLE="${raw ?? ''}". Expected one of: all, api, worker.`);
}

export function parseDbPoolMax(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 10;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error(`Invalid DB_POOL_MAX="${raw}". Expected an integer between 1 and 100.`);
  }
  return parsed;
}

async function runUnifiedServer(): Promise<void> {
  const role = parseAgentportRole(process.env.AGENTPORT_ROLE);

  if (role === 'api') {
    setUnifiedMode(false);
    const { startApiServer } = await import('../packages/api/src/index.js');
    await startApiServer({ unified: false, registerSignalHandlers: true });
    return;
  }

  if (role === 'worker') {
    setUnifiedMode(false);
    const { startWorker } = await import('../packages/worker/src/index.js');
    await startWorker({ unified: false, registerSignalHandlers: true });
    return;
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required when AGENTPORT_ROLE=all.');
  }
  const poolMax = parseDbPoolMax(process.env.DB_POOL_MAX);
  const { version }: { version: string } = await Bun.file(new URL('../package.json', import.meta.url)).json();
  const nodeEnv = process.env.NODE_ENV ?? 'production';
  const logger = createServiceLogger({
    service: 'api',
    env: nodeEnv,
    version,
    level: process.env.LOG_LEVEL ?? 'info',
    pretty: nodeEnv === 'development',
  }).child({ runtime: 'unified', role });

  installProcessGuards(logger);
  setUnifiedMode(true);

  const { db, client } = createDb(databaseUrl, { max: poolMax });
  const [{ startWorker }, { startApiServer }] = await Promise.all([
    import('../packages/worker/src/index.js'),
    import('../packages/api/src/index.js'),
  ]);

  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  let api: Awaited<ReturnType<typeof startApiServer>> | undefined;

  try {
    worker = await startWorker({ db, client, unified: true, registerSignalHandlers: false });
    api = await startApiServer({ db, client, unified: true, registerSignalHandlers: false });
  } catch (err) {
    logger.error({ err }, 'unified runtime startup failed');
    await api?.close().catch((closeErr: unknown) => logger.error({ err: closeErr }, 'api startup cleanup failed'));
    await worker
      ?.close()
      .catch((closeErr: unknown) => logger.error({ err: closeErr }, 'worker startup cleanup failed'));
    localBus.clear();
    setUnifiedMode(false);
    await client.close().catch((closeErr: unknown) => logger.error({ err: closeErr }, 'db startup cleanup failed'));
    throw err;
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'unified runtime shutting down');
    let code = 0;

    // 1. Stop API first to reject new HTTP requests and drain active SSE connections.
    if (api) {
      const apiCode = await api.close().catch((err: unknown) => {
        logger.error({ err }, 'api shutdown failed');
        return 1;
      });
      if (apiCode !== 0) code = 1;
    }

    // 2. Stop Worker next to abort/drain sandboxes and close BullMQ queues.
    if (worker) {
      const workerCode = await worker.close().catch((err: unknown) => {
        logger.error({ err }, 'worker shutdown failed');
        return 1;
      });
      if (workerCode !== 0) code = 1;
    }

    // 3. Clear in-process bus and finally close the shared DB pool.
    localBus.clear();
    setUnifiedMode(false);
    await client.close().catch((err: unknown) => {
      code = 1;
      logger.error({ err }, 'shared database close failed');
    });

    logger.info({ code }, 'unified runtime stopped');
    process.exit(code);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  logger.info({ port: api.server.port, dbPoolMax: poolMax }, 'unified runtime started');
}

if (import.meta.main) {
  try {
    await runUnifiedServer();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
