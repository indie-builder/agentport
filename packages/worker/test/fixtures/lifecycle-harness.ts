import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createDb, newId, repo, schema } from '@agentport/db';
import {
  type ChatEvent,
  DEFAULT_MEMORY_POLICY,
  knowledgeBaseSettingsSchema,
  OUTPUTS_CONTAINER_DIR,
  runStreamKey,
} from '@agentport/shared';
import { createBunRedisClient, type Job } from 'bullmq';
import { RedisClient } from 'bun';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { loadConfig } from '../../src/config.js';
import {
  cleanupSandboxIdOf,
  createLoadAgentPlugins,
  createSandboxEnvFactory,
  denyQueuedRun,
  toEntry,
} from '../../src/handlers.js';
import type { ChunkDraft, KnowledgeDeps } from '../../src/knowledge/ingestion.js';
import { closeRunnerClient, configureRunnerClient } from '../../src/runner-client.js';
import type { runAgentJob } from '../../src/runs/execute.js';
import { createWorkspaceAssembly } from '../../src/runs/workspace-assembly.js';
import type { Sandbox, SandboxCreateOptions, SandboxProvider } from '../../src/sandbox/provider.js';
import { SessionSandboxes } from '../../src/sandbox/sessions.js';
import { createIsolatedDatabase, type IsolatedDatabase } from '../isolated-db.js';

async function probeDatabase(url: string | undefined): Promise<boolean> {
  if (!url) return false;
  let client: ReturnType<typeof createDb>['client'] | undefined;
  try {
    ({ client } = createDb(url, { max: 1 }));
    await client.unsafe('select 1');
    return true;
  } catch {
    return false;
  } finally {
    await client?.close().catch(() => undefined);
  }
}

async function probeBunRedis(url: string | undefined): Promise<boolean> {
  if (!url) return false;
  const c = new RedisClient(url, { connectionTimeout: 1_000, maxRetries: 1, autoReconnect: false });
  try {
    await c.connect();
    return (await c.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    c.close();
  }
}

export function bunRedisConnection(url: string) {
  const connection = createBunRedisClient(new RedisClient(url));
  return { connection, close: () => connection.quit() };
}

interface RunBehavior {
  holdUntilRelease?: boolean;
  unconfirmedCancel?: boolean;
  events?: ChatEvent[];
  outputFile?: { relativePath: string; content: string };
  onStarted?: () => void;
}

class SandboxControl implements SandboxProvider {
  created: SandboxCreateOptions[] = [];
  started: string[] = [];
  destroyFails = 0;
  behavior: RunBehavior = {};
  releaseHeld: (() => void) | null = null;
  private finishChild: (() => void) | null = null;

  reset(): void {
    this.created = [];
    this.started = [];
    this.destroyFails = 0;
    this.behavior = {};
    this.releaseHeld = null;
  }

  async create(options: SandboxCreateOptions): Promise<Sandbox> {
    this.created.push(options);
    let settle!: (code: number) => void;
    let done = false;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      exited: new Promise<number>((r) => {
        settle = r;
      }),
    });
    const emit = (frame: Record<string, unknown>) =>
      child.stdout.write(`${JSON.stringify(frame)}\n`);
    this.finishChild = () => {
      if (done) return;
      done = true;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      settle(0);
    };
    const outDir = options.extraMounts?.find(
      (m) => m.containerPath === OUTPUTS_CONTAINER_DIR,
    )?.hostPath;
    let buf = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buf += String(chunk);
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const frame = JSON.parse(buf.slice(0, nl)) as { type: string; runId?: string };
        buf = buf.slice(nl + 1);
        if (frame.type === 'start' && frame.runId !== undefined) {
          const { runId } = frame;
          const b = { ...this.behavior };
          this.started.push(runId);
          emit({ type: 'started', runId });
          void (async () => {
            if (b.outputFile && outDir) {
              const dst = join(outDir, b.outputFile.relativePath);
              await mkdir(join(dst, '..'), { recursive: true });
              await writeFile(dst, b.outputFile.content);
            }
            const evs: ChatEvent[] = b.events ?? [
              { type: 'assistant_text', text: 'ok', blockIndex: 0 },
              { type: 'run_finished', status: 'succeeded', turns: 1, sessionId: `sdk-${runId}` },
            ];
            for (const event of evs) emit({ type: 'event', runId, event });
            b.onStarted?.();
            if (b.holdUntilRelease) {
              await new Promise<void>((r) => {
                this.releaseHeld = r;
              });
            }
            if (!b.unconfirmedCancel) {
              emit({ type: 'settled', runId, code: 0, signal: null, stopped: true });
            }
          })();
        } else if (frame.type === 'cancel' && frame.runId !== undefined) {
          const { runId } = frame;
          setTimeout(
            () =>
              emit({
                type: 'settled',
                runId,
                code: null,
                signal: null,
                stopped: false,
                error: 'cancel unconfirmed',
              }),
            10,
          );
        }
      }
    });
    setTimeout(() => emit({ type: 'ready' }), 0);
    return {
      id: options.name ?? `fake-sbx-${crypto.randomUUID().slice(0, 8)}`,
      child: child as unknown as Sandbox['child'],
    };
  }

  async destroy(sandbox: Sandbox): Promise<void> {
    await this.destroyById(sandbox.id);
  }

  async destroyById(_id: string): Promise<void> {
    this.finishChild?.();
    if (this.destroyFails > 0) {
      this.destroyFails -= 1;
      throw new Error('docker rm -f failed');
    }
  }
}

async function createWorkerLifecycleHarness(isolated: IsolatedDatabase, redisUrl: string) {
  const logger = pino({ level: 'silent' });
  const dbHandle = createDb(isolated.url);
  const { db } = dbHandle;
  const workdir = await mkdtemp(join(await realpath(tmpdir()), 'worker-lifecycle-'));
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: isolated.url,
    REDIS_URL: redisUrl,
    WORKSPACES_DIR: workdir,
    HOST_WORKSPACES_DIR: workdir,
    LOG_LEVEL: 'error',
  });
  configureRunnerClient(redisUrl, logger);
  const sbx = new SandboxControl();
  const sessionSandboxes = new SessionSandboxes({
    provider: sbx,
    idleTimeoutMs: config.SANDBOX_IDLE_TIMEOUT_MS,
    maxActive: config.SANDBOX_MAX_ACTIVE,
    logger,
    resolveRuntimeEnvironment: async () => ({
      environmentId: 'rte_lc',
      environmentName: 'lc',
      versionId: 'rtv_lc',
      imageId: `sha256:${'a'.repeat(64)}`,
    }),
  });
  const stubProxy = {
    url: 'http://host.docker.internal:0',
    localUrl: 'http://127.0.0.1:0',
    issueToken: (id: string) => `tok-${id}`,
    revokeToken: () => undefined,
    close: async () => undefined,
  };
  const runDeps: Parameters<typeof runAgentJob>[1] = {
    db,
    client: dbHandle.client,
    config,
    logger,
    workspacesDir: workdir,
    hostWorkspacesDir: workdir,
    sandboxApiUrl: config.SANDBOX_API_URL,
    sandboxClosing: new AbortController(),
    sessionSandboxes,
    modelProxy: stubProxy,
    denyQueuedRun,
    loadAgentPlugins: createLoadAgentPlugins(db, logger),
    writeWorkspace: createWorkspaceAssembly({ db, workspacesDir: workdir, logger }),
    toEntry,
    sandboxEnv: createSandboxEnvFactory(config, stubProxy),
    cleanupSandboxIdOf,
  };
  const servers: Array<{ stop(force?: boolean): void }> = [];

  function startHttpStub(fetchHandler: (req: Request) => Response | Promise<Response>): string {
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: fetchHandler });
    servers.push(srv);
    return `http://127.0.0.1:${srv.port}`;
  }

  async function seedUser(
    perms: Array<{ id: string; scope: typeof schema.rolePermissions.$inferInsert.scope }> = [
      { id: 'agents.use', scope: 'authorized_agents' },
      { id: 'conversations.create', scope: 'own_data' },
    ],
  ) {
    const uid = crypto.randomUUID().slice(0, 8);
    const businessId = `worker-user-${uid}`;
    const userId = `auth-user-${uid}`;
    const roleId = newId('role');
    await db
      .insert(schema.authUsers)
      .values({ id: userId, businessId, name: uid, email: `${businessId}@test.local` });
    await db.insert(schema.roles).values({ id: roleId, name: `role-${uid}` });
    if (perms.length > 0) {
      await db
        .insert(schema.rolePermissions)
        .values(perms.map((p) => ({ roleId, permissionId: p.id, scope: p.scope })));
    }
    await db.insert(schema.userRoles).values({ businessId, roleId });
    return { businessId, userId, roleId };
  }

  async function seedRun(input: {
    businessId: string;
    memoryPolicy?: typeof DEFAULT_MEMORY_POLICY;
    channelId?: string;
    conversationId?: string;
    agentId?: string;
    trigger?: 'chat' | 'channel';
  }) {
    let agentId = input.agentId;
    let slug = '';
    if (agentId === undefined) {
      agentId = newId('agent');
      slug = `agt-${agentId.slice(4, 14)}`;
      await db.insert(schema.agents).values({
        id: agentId,
        slug,
        name: slug,
        model: 'claude-test',
        memoryPolicy: input.memoryPolicy ?? DEFAULT_MEMORY_POLICY,
        createdBy: input.businessId,
        ownerBusinessId: input.businessId,
      });
      await db
        .insert(schema.agentMembers)
        .values({ agentId, businessId: input.businessId, canUse: true, canMaintain: true });
    } else {
      slug =
        (
          await db
            .select({ slug: schema.agents.slug })
            .from(schema.agents)
            .where(eq(schema.agents.id, agentId))
        )[0]?.slug ?? '';
    }
    let conversationId = input.conversationId;
    if (conversationId === undefined) {
      conversationId = newId('conversation');
      await db.insert(schema.conversations).values({
        id: conversationId,
        agentId,
        title: 'lc',
        createdBy: input.businessId,
        ...(input.channelId ? { channelId: input.channelId } : {}),
      });
    }
    const runId = newId('run');
    await db.insert(schema.agentRuns).values({
      id: runId,
      conversationId,
      agentId,
      trigger: input.trigger ?? (input.channelId ? 'channel' : 'chat'),
      subjectKind: 'user',
      initiatedBy: input.businessId,
      ...(input.channelId ? { channelId: input.channelId } : {}),
    });
    await db.insert(schema.messages).values({
      id: newId('message'),
      conversationId,
      role: 'user',
      content: { type: 'text', text: 'hello worker' },
      runId,
      senderBusinessId: input.businessId,
    });
    const job = {
      data: { runId, agentId, conversationId, prompt: 'hello worker' },
      attemptsMade: 0,
      opts: { attempts: 1 },
    } as unknown as Job;
    return { agentId, slug, conversationId, runId, job };
  }

  async function seedKnowledgeFixture() {
    const embedUrl = startHttpStub(async (req) => {
      const { input } = (await req.json()) as { input: string[] };
      return Response.json({
        data: input.map((_, i) => ({
          index: i,
          embedding: Array.from({ length: 1024 }, (_, j) => (j === 0 ? i + 1 : 0)),
        })),
      });
    });
    const kbId = crypto.randomUUID().slice(0, 8);
    const kbDir = join(workdir, `kb-${kbId}`);
    const serverId = newId('server');
    const profileId = newId('knowledgeModelProfile');
    await db.insert(schema.servers).values({
      id: serverId,
      name: `kb-srv-${kbId}`,
      kind: 'knowledge',
      config: { knowledgeBaseId: `pending-${kbId}` },
    });
    await db.insert(schema.knowledgeModelProfiles).values({
      id: profileId,
      kind: 'embedding',
      name: `emb-${kbId}`,
      endpointUrl: embedUrl,
      model: 'test-embed',
      dimensions: 1024,
      secretsEncrypted: 'enc',
      enabled: true,
    });
    const base = await repo.knowledge.createBase(db, {
      slug: `kb-${kbId}`,
      name: `KB ${kbId}`,
      description: '',
      serverId,
      embeddingProfileId: profileId,
      rerankProfileId: null,
      settings: knowledgeBaseSettingsSchema.parse({
        chunkTokens: 400,
        chunkOverlap: 40,
        wikiAutoUpdate: false,
      }),
    });
    const upload = async (content: string, title: string) => {
      const data = Buffer.from(content, 'utf8');
      const sha = new Bun.CryptoHasher('sha256').update(data).digest('hex');
      const documentId = newId('knowledgeDocument');
      await db.insert(schema.knowledgeDocuments).values({
        id: documentId,
        baseId: base.id,
        title,
        sourceType: 'upload',
        sourceId: null,
        sourceUrl: null,
        sourcePath: null,
        mimeType: 'text/markdown',
        sizeBytes: data.length,
        status: 'pending',
        contentHash: sha,
        metadata: { originalFilename: title },
      });
      await mkdir(join(kbDir, 'blobs', sha.slice(0, 2)), { recursive: true });
      await writeFile(join(kbDir, 'blobs', sha.slice(0, 2), sha), data);
      const created = await repo.knowledge.createJob(db, {
        type: 'ingest',
        baseId: base.id,
        documentId,
        sourceId: null,
        payload: { type: 'ingest', documentId, publish: 'automatic' },
      });
      const claimed = await repo.knowledge.claimJob(db, created.id);
      if (!claimed) throw new Error('expected claimed job');
      return { documentId, job: claimed };
    };
    const chunkMarkdown = (md: string): ChunkDraft[] =>
      md
        .split(/\n{2,}/)
        .map((c) => c.trim())
        .filter(Boolean)
        .map((content) => ({ kind: 'text', heading: null, content, pageFrom: null, pageTo: null }));
    const deps: KnowledgeDeps = {
      db,
      logger,
      knowledgeDir: kbDir,
      parse: async ({ data }) => ({ markdown: data.toString('utf8'), images: [], pageMap: [] }),
      chunkMarkdown,
      connectors: {} as KnowledgeDeps['connectors'],
      anthropicBaseUrl: undefined,
      decrypt: () => ({ apiKey: 'test-key' }),
    };
    return { kbDir, deps, upload };
  }

  async function readStream(runId: string): Promise<ChatEvent[]> {
    const r = new RedisClient(redisUrl);
    try {
      return (await r.xrange(runStreamKey(runId), '-', '+')).map(
        ([, fields]) => JSON.parse(fields[1] ?? '{}') as ChatEvent,
      );
    } finally {
      r.close();
    }
  }

  const runRow = async (id: string) =>
    (await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, id)))[0];
  const evalRow = async (id: string) =>
    (await db.select().from(schema.evalRuns).where(eq(schema.evalRuns.id, id)))[0];

  async function close(): Promise<void> {
    sbx.destroyFails = 0;
    sbx.releaseHeld?.();
    await sessionSandboxes.close().catch(() => undefined);
    await closeRunnerClient();
    for (const s of servers.splice(0).reverse()) s.stop(true);
    await rm(workdir, { recursive: true, force: true });
    await dbHandle.client.close().catch(() => undefined);
    await isolated.close();
  }

  return {
    db,
    config,
    logger,
    workdir,
    sbx,
    sessionSandboxes,
    runDeps,
    startHttpStub,
    seedUser,
    seedRun,
    seedKnowledgeFixture,
    readStream,
    runRow,
    evalRow,
    close,
  };
}

export async function createReadyLifecycleHarness(redisUrl: string) {
  const envDbUrl = process.env.DATABASE_URL?.trim();
  if (process.env.AGENTPORT_ISOLATED_DB === '1' && envDbUrl) {
    const [dbOk, redisOk] = await Promise.all([probeDatabase(envDbUrl), probeBunRedis(redisUrl)]);
    if (!dbOk || !redisOk) return null;
    const name = new URL(envDbUrl).pathname.replace(/^\//, '') || 'isolated';
    return createWorkerLifecycleHarness(
      { name, url: envDbUrl, close: async () => undefined },
      redisUrl,
    );
  }
  const [isolated, redisOk] = await Promise.all([
    createIsolatedDatabase('worker_run_lifecycle'),
    probeBunRedis(redisUrl),
  ]);
  if (isolated === null || !redisOk) {
    await isolated?.close();
    return null;
  }
  return createWorkerLifecycleHarness(isolated, redisUrl);
}
