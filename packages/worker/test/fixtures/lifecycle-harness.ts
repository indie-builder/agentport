import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { createDb, newId, repo, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { createBunRedisClient, type Job, Queue } from 'bullmq';
import { RedisClient } from 'bun';
import { eq } from 'drizzle-orm';
import pino from 'pino';

import { loadConfig } from '../../src/config.js';
import type { ChunkDraft, KnowledgeDeps } from '../../src/knowledge/ingestion.js';
import { closeRunnerClient, configureRunnerClient } from '../../src/runner-client.js';
import type { RunAgentJobDeps } from '../../src/runs/execute.js';
import type { Sandbox, SandboxCreateOptions, SandboxProvider } from '../../src/sandbox/docker.js';
import { SessionSandboxes } from '../../src/sandbox/sessions.js';
import { createIsolatedDatabase, type IsolatedDatabase } from '../isolated-db.js';

const T = schema;

async function probeDb(url?: string) {
  if (!url) return false;
  const { client } = createDb(url, { max: 1 });
  try {
    await client.unsafe('select 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function probeRedis(url?: string) {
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

interface RunBehavior {
  holdUntilRelease?: boolean;
  unconfirmedCancel?: boolean;
  events?: S.ChatEvent[];
  outputFile?: { relativePath: string; content: string };
  onStarted?: () => void;
}

class SandboxControl implements SandboxProvider {
  created: SandboxCreateOptions[] = [];
  started: string[] = [];
  startFrames: Array<{ runId: string; task: S.SandboxTaskInput; env: Record<string, string> }> = [];
  destroyFails = 0;
  behavior: RunBehavior = {};
  releaseHeld: (() => void) | null = null;
  private finishChild: (() => void) | null = null;

  reset() {
    [this.created, this.started, this.startFrames, this.destroyFails, this.behavior, this.releaseHeld] = [
      [],
      [],
      [],
      0,
      {},
      null,
    ];
  }

  async create(options: SandboxCreateOptions): Promise<Sandbox> {
    this.created.push(options);
    const { promise: exited, resolve: settle } = Promise.withResolvers<number>();
    let done = false;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      exited,
    });
    const emit = (frame: Record<string, unknown>) => child.stdout.write(`${JSON.stringify(frame)}\n`);
    this.finishChild = () => {
      if (done) return;
      done = true;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      settle(0);
    };
    const outDir = options.extraMounts?.find((m) => m.containerPath === S.OUTPUTS_CONTAINER_DIR)?.hostPath;
    let buf = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buf += String(chunk);
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const frame = JSON.parse(buf.slice(0, nl)) as {
          type: string;
          runId?: string;
          task?: S.SandboxTaskInput;
          env?: Record<string, string>;
        };
        buf = buf.slice(nl + 1);
        if (frame.type === 'start' && frame.runId !== undefined) {
          const { runId } = frame;
          const b = { ...this.behavior };
          this.started.push(runId);
          if (frame.task && frame.env) this.startFrames.push({ runId, task: frame.task, env: frame.env });
          emit({ type: 'started', runId });
          void (async () => {
            if (b.outputFile && outDir) {
              const dst = join(outDir, b.outputFile.relativePath);
              await mkdir(join(dst, '..'), { recursive: true });
              await writeFile(dst, b.outputFile.content);
            }
            const evs: S.ChatEvent[] = b.events ?? [
              { type: 'assistant_text', text: 'ok', blockIndex: 0 },
              { type: 'run_finished', status: 'succeeded', turns: 1, sessionId: `sdk-${runId}` },
            ];
            for (const event of evs) emit({ type: 'event', runId, event });
            b.onStarted?.();
            if (b.holdUntilRelease) {
              const held = Promise.withResolvers<void>();
              this.releaseHeld = held.resolve;
              await held.promise;
            }
            if (!b.unconfirmedCancel) emit({ type: 'settled', runId, code: 0, signal: null, stopped: true });
          })();
        } else if (frame.type === 'cancel' && frame.runId !== undefined) {
          const { runId } = frame;
          const frameOut = {
            type: 'settled',
            runId,
            code: null,
            signal: null,
            stopped: false,
            error: 'cancel unconfirmed',
          };
          setTimeout(() => emit(frameOut), 10);
        }
      }
    });
    setTimeout(() => emit({ type: 'ready' }), 0);
    return {
      id: options.name ?? `fake-sbx-${crypto.randomUUID().slice(0, 8)}`,
      child: child as unknown as Sandbox['child'],
    };
  }

  destroy(sandbox: Sandbox) {
    return this.destroyById(sandbox.id);
  }

  async destroyById(_id: string) {
    this.finishChild?.();
    if (this.destroyFails > 0) {
      this.destroyFails -= 1;
      throw new Error('docker rm -f failed');
    }
  }
}

async function createWorkerLifecycleHarness(isolated: IsolatedDatabase, redisUrl: string) {
  const logger = pino({ level: 'silent' });
  const { db, client } = createDb(isolated.url);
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
  const runDeps: RunAgentJobDeps = {
    db,
    client,
    config,
    logger,
    workspacesDir: workdir,
    hostWorkspacesDir: workdir,
    sandboxClosing: new AbortController(),
    sessionSandboxes,
    modelProxy: {
      url: 'http://host.docker.internal:0',
      localUrl: 'http://127.0.0.1:0',
      issueToken: (id) => `tok-${id}`,
      revokeToken: () => undefined,
      bindSessionRun: () => undefined,
      unbindSessionRun: () => undefined,
      revokeSessionToken: () => undefined,
      close: async () => undefined,
    },
  };
  const servers: Array<{ stop(force?: boolean): void }> = [];
  const startHttpStub = (fetch: (req: Request) => Response | Promise<Response>) => {
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch });
    servers.push(srv);
    return `http://127.0.0.1:${srv.port}`;
  };

  async function seedUser(
    perms: Array<{ id: string; scope: typeof T.rolePermissions.$inferInsert.scope }> = [
      { id: 'agents.use', scope: 'authorized_agents' },
      { id: 'conversations.create', scope: 'own_data' },
    ],
  ) {
    const uid = crypto.randomUUID().slice(0, 8);
    const [businessId, userId, roleId] = [`worker-user-${uid}`, `auth-user-${uid}`, newId('role')];
    await db.insert(T.authUsers).values({ id: userId, businessId, name: uid, email: `${businessId}@test.local` });
    await db.insert(T.roles).values({ id: roleId, name: `role-${uid}` });
    if (perms.length)
      await db.insert(T.rolePermissions).values(perms.map((p) => ({ roleId, permissionId: p.id, scope: p.scope })));
    await db.insert(T.userRoles).values({ businessId, roleId });
    return { businessId, userId, roleId };
  }

  async function seedAgent(businessId: string, extra: Partial<typeof T.agents.$inferInsert> = {}) {
    const agentId = newId('agent');
    const slug = extra.slug ?? `agt-${agentId.slice(4, 14)}`;
    await db.insert(T.agents).values({
      id: agentId,
      slug,
      name: slug,
      model: 'claude-test',
      createdBy: businessId,
      ownerBusinessId: businessId,
      ...extra,
    });
    if (!extra.parentId)
      await db.insert(T.agentMembers).values({ agentId, businessId, canUse: true, canMaintain: true });
    return { agentId, slug };
  }

  async function seedRun(input: {
    businessId: string;
    memoryPolicy?: typeof S.DEFAULT_MEMORY_POLICY;
    channelId?: string;
    conversationId?: string;
    agentId?: string;
    trigger?: 'chat' | 'channel';
  }) {
    const agent = input.agentId
      ? {
          agentId: input.agentId,
          slug:
            (await db.select({ slug: T.agents.slug }).from(T.agents).where(eq(T.agents.id, input.agentId)))[0]?.slug ??
            '',
        }
      : await seedAgent(input.businessId, {
          memoryPolicy: input.memoryPolicy ?? S.DEFAULT_MEMORY_POLICY,
        });
    let { conversationId } = input;
    if (!conversationId) {
      conversationId = newId('conversation');
      await db.insert(T.conversations).values({
        id: conversationId,
        agentId: agent.agentId,
        title: 'lc',
        createdBy: input.businessId,
        ...(input.channelId ? { channelId: input.channelId } : {}),
      });
    }
    const runId = newId('run');
    await db.insert(T.agentRuns).values({
      id: runId,
      conversationId,
      agentId: agent.agentId,
      trigger: input.trigger ?? (input.channelId ? 'channel' : 'chat'),
      subjectKind: 'user',
      initiatedBy: input.businessId,
      ...(input.channelId ? { channelId: input.channelId } : {}),
    });
    await db.insert(T.messages).values({
      id: newId('message'),
      conversationId,
      role: 'user',
      content: { type: 'text', text: 'hello worker' },
      runId,
      senderBusinessId: input.businessId,
    });
    const job = {
      data: { runId, agentId: agent.agentId, conversationId, prompt: 'hello worker' },
      attemptsMade: 0,
      opts: { attempts: 1 },
    } as unknown as Job;
    return { ...agent, conversationId, runId, job };
  }

  async function seedChannelLane(businessId: string, agentId: string) {
    const [channelId, conversationId] = [newId('channel'), newId('conversation')];
    await db.insert(T.channels).values({ id: channelId, name: `ch-${channelId.slice(4, 10)}`, createdBy: businessId });
    await db.insert(T.channelMembers).values({ channelId, businessId, role: 'member' });
    await db
      .insert(T.conversations)
      .values({ id: conversationId, agentId, channelId, title: 'lane', createdBy: businessId });
    await db
      .insert(T.channelAgentBindings)
      .values({ channelId, agentId, conversationId, status: 'active', addedBy: businessId });
    return { channelId, conversationId };
  }

  async function withRedis<R>(fn: (r: RedisClient) => Promise<R>) {
    const r = new RedisClient(redisUrl);
    try {
      return await fn(r);
    } finally {
      r.close();
    }
  }

  async function openTestQueue<Data = unknown>(name: string, prefix?: string) {
    const connection = createBunRedisClient(new RedisClient(redisUrl));
    const queue = new Queue<Data>(name, { connection, ...(prefix ? { prefix } : {}) });
    return {
      queue,
      close: async () => {
        await queue.obliterate({ force: true }).catch(() => undefined);
        await queue.close();
        await connection.quit();
      },
    };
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
    const [serverId, profileId] = [newId('server'), newId('knowledgeModelProfile')];
    await db.insert(T.servers).values({
      id: serverId,
      name: `kb-srv-${kbId}`,
      kind: 'knowledge',
      config: { knowledgeBaseId: `pending-${kbId}` },
    });
    await db.insert(T.knowledgeModelProfiles).values({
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
      settings: S.knowledgeBaseSettingsSchema.parse({
        chunkTokens: 400,
        chunkOverlap: 40,
        wikiAutoUpdate: false,
      }),
    });
    const upload = async (content: string, title: string) => {
      const data = Buffer.from(content, 'utf8');
      const sha = new Bun.CryptoHasher('sha256').update(data).digest('hex');
      const documentId = newId('knowledgeDocument');
      await db.insert(T.knowledgeDocuments).values({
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
      const job = await repo.knowledge.claimJob(db, created.id);
      if (!job) throw new Error('expected claimed job');
      return { documentId, job };
    };
    const deps: KnowledgeDeps = {
      db,
      logger,
      knowledgeDir: kbDir,
      parse: async ({ data }) => ({ markdown: data.toString('utf8'), images: [], pageMap: [] }),
      chunkMarkdown: (md): ChunkDraft[] =>
        md
          .split(/\n{2,}/)
          .map((c) => c.trim())
          .filter(Boolean)
          .map((content) => ({
            kind: 'text',
            heading: null,
            content,
            pageFrom: null,
            pageTo: null,
          })),
      connectors: {} as KnowledgeDeps['connectors'],
      anthropicBaseUrl: undefined,
      decrypt: () => ({ apiKey: 'test-key' }),
    };
    return { kbDir, deps, upload };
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
    seedAgent,
    seedRun,
    seedChannelLane,
    seedKnowledgeFixture,
    withRedis,
    openTestQueue,
    readStream: (runId: string) =>
      withRedis(async (r) =>
        (await r.xrange(S.runStreamKey(runId), '-', '+')).map(([, f]) => JSON.parse(f[1] ?? '{}') as S.ChatEvent),
      ),
    cancelRun: (runId: string) =>
      withRedis(async (r) => {
        await r.set(S.runCancelKey(runId), '1', 'EX', 60);
        await r.publish(S.runCancelKey(runId), '1');
      }),
    runRow: async (id: string) => (await db.select().from(T.agentRuns).where(eq(T.agentRuns.id, id)))[0],
    evalRow: async (id: string) => (await db.select().from(T.evalRuns).where(eq(T.evalRuns.id, id)))[0],
    async close() {
      sbx.destroyFails = 0;
      sbx.releaseHeld?.();
      await sessionSandboxes.close().catch(() => undefined);
      await closeRunnerClient();
      for (const s of servers.splice(0).reverse()) s.stop(true);
      await rm(workdir, { recursive: true, force: true });
      await client.close().catch(() => undefined);
      await isolated.close();
    },
  };
}

export async function createReadyLifecycleHarness(redisUrl: string) {
  const envDbUrl = process.env.DATABASE_URL?.trim();
  if (process.env.AGENTPORT_ISOLATED_DB === '1' && envDbUrl) {
    const [dbOk, redisOk] = await Promise.all([probeDb(envDbUrl), probeRedis(redisUrl)]);
    if (!dbOk || !redisOk) return null;
    const name = new URL(envDbUrl).pathname.replace(/^\//, '') || 'isolated';
    return createWorkerLifecycleHarness({ name, url: envDbUrl, close: async () => undefined }, redisUrl);
  }
  const [isolated, redisOk] = await Promise.all([createIsolatedDatabase('worker_run_lifecycle'), probeRedis(redisUrl)]);
  if (!isolated || !redisOk) {
    await isolated?.close();
    return null;
  }
  return createWorkerLifecycleHarness(isolated, redisUrl);
}
