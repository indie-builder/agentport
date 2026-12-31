import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getOpenAPIMeta } from '@agentport/contract/access';
import { chatContract } from '@agentport/contract/chat';
import {
  AppError,
  cleanupExpiredStagedAttachments,
  conversationInputsDir,
  readStagedAttachment,
  sha256Hex,
  stageAttachmentStream,
} from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, repo } from '@agentport/db';
import {
  ATTACHMENT_LIMITS,
  CHAT_PREWARM_CHANNEL,
  chatRequestSchema,
  type PermissionGrant,
  type Principal,
  userEventsChannel,
  type UserRealtimeEvent,
} from '@agentport/shared';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { Config } from '../src/config.js';
import type { AuthService } from '../src/http/auth.js';
import type { AppContext, HttpEnv, RequestContext } from '../src/http/context.js';
import { errorProblem } from '../src/http/errors.js';
import { registerChatHttp } from '../src/modules/chat/http.js';
import { prewarmChat, resetChatPrewarmLimiter } from '../src/modules/chat/prewarm.js';
import { startRun } from '../src/modules/chat/use-cases.js';
import { registerEventsHttp } from '../src/modules/events/http.js';
import * as capacityMod from '../src/modules/runs/capacity.js';
import * as enqueueMod from '../src/modules/runs/enqueue.js';
import { createUserEventsHub, type UserEventsSubscriberClient } from '../src/queue/user-events.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const tempDirs: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agentport-p1w2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spies.length > 0) spies.pop()?.mockRestore();
  resetChatPrewarmLimiter();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: 'postgres://agentport:agentport@127.0.0.1:5432/agentport',
    DB_POOL_MAX: 2,
    WORKSPACES_DIR: '/tmp',
    KNOWLEDGE_DIR: '/tmp',
    SANDBOX_IMAGE: 'agentport/sandbox:dev',
    SANDBOX_API_URL: 'http://127.0.0.1:3000',
    APP_SECRET_KEY,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
    PORT: 3000,
    SELF_URL: 'http://127.0.0.1:3000',
    ADMIN_USER: 'admin',
    ADMIN_PASSWORD: 'test-admin-password-123',
    JWT_SECRET: '0123456789abcdef0123456789abcdef',
    CORS_ORIGINS: 'http://localhost:5173',
    APPROVAL_WAIT_MS: 60_000,
    GENERATED_PRIVATE_HOST_ALLOWLIST: '',
    MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: '',
    KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '',
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: '',
    WREN_RUNTIME_URL: '',
    DB_PREPARE: true,
    ...overrides,
  };
}

function makeUserPrincipal(businessId: string, grants: PermissionGrant[]): Extract<Principal, { kind: 'user' }> {
  return {
    kind: 'user',
    authUserId: `auth_${businessId}`,
    businessId,
    username: businessId,
    name: businessId,
    roles: [{ id: 'role_user', name: '用户', systemKey: 'user' }],
    grants,
  };
}

function makeRequestContext(overrides: Partial<RequestContext> = {}): RequestContext {
  const base: AppContext = {
    db: {} as Database,
    client: {} as AppContext['client'],
    config: makeTestConfig(),
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
  };
  return {
    ...base,
    principal: null,
    requestId: 'req_p1w2_1',
    request: new Request('http://127.0.0.1/api/chat/attachments', { method: 'POST' }),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: performance.now(),
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

function createTestApp(
  config: Config,
  resolvePrincipal: (req: Request) => Principal | null,
  register: (app: Hono<HttpEnv>) => void,
) {
  const app = new Hono<HttpEnv>();
  app.use('*', async (c, next) => {
    const ctx = makeRequestContext({
      config,
      request: c.req.raw,
      authenticate: async (reqCtx) => {
        reqCtx.principal = resolvePrincipal(c.req.raw);
      },
    });
    c.set('context', ctx);
    await next();
  });
  app.onError((error, c) => {
    const req = c.get('context');
    const body = errorProblem(req.requestId, error);
    return c.body(JSON.stringify(body), body.status as ContentfulStatusCode, {
      'content-type': 'application/problem+json; charset=utf-8',
    });
  });
  register(app);
  return app;
}

function makeFakePubSub() {
  const subs = new Map<string, Set<(msg: string, ch: string) => void>>();
  let subscriberCreatedCount = 0;
  const subscribeCalls: string[] = [];
  const unsubscribeCalls: string[] = [];

  const createSubscriber = (): UserEventsSubscriberClient => {
    subscriberCreatedCount += 1;
    const client: UserEventsSubscriberClient = {
      async subscribe(channel, listener) {
        subscribeCalls.push(channel);
        const set = subs.get(channel) ?? new Set();
        set.add(listener);
        subs.set(channel, set);
      },
      async unsubscribe(channel, listener) {
        unsubscribeCalls.push(channel);
        const set = subs.get(channel);
        if (!set) return;
        if (listener) set.delete(listener);
        else set.clear();
        if (set.size === 0) subs.delete(channel);
      },
      close() {
        subs.clear();
      },
      onclose: null,
      onconnect: null,
    };
    return client;
  };

  const publisher = {
    async publish(channel: string, message: string) {
      const set = subs.get(channel);
      if (!set) return 0;
      for (const fn of set) fn(message, channel);
      return set.size;
    },
  };

  return {
    createSubscriber,
    publisher,
    get subscriberCreatedCount() {
      return subscriberCreatedCount;
    },
    subscribeCalls,
    unsubscribeCalls,
    activeChannels: () => [...subs.keys()],
  };
}

describe('POST /api/chat/attachments & staged attachment consumption', () => {
  const alice = makeUserPrincipal('biz_alice', [
    { permissionId: 'conversations.create', scope: 'own_data' },
    { permissionId: 'conversations.read', scope: 'own_data' },
    { permissionId: 'conversations.update', scope: 'own_data' },
    { permissionId: 'agents.read', scope: 'authorized_agents' },
    { permissionId: 'agents.use', scope: 'authorized_agents' },
  ]);
  const bob = makeUserPrincipal('biz_bob', [
    { permissionId: 'conversations.create', scope: 'own_data' },
    { permissionId: 'agents.read', scope: 'authorized_agents' },
    { permissionId: 'agents.use', scope: 'authorized_agents' },
  ]);

  test('uploads multipart attachment with 201 JSON, validates extension/MIME/magic/size, and isolates by businessId', async () => {
    const workspacesDir = await makeTempDir();
    const config = makeTestConfig({ WORKSPACES_DIR: workspacesDir });
    const app = createTestApp(
      config,
      (req) => {
        const who = req.headers.get('x-test-user');
        if (who === 'alice') return alice;
        if (who === 'bob') return bob;
        if (who === 'no-perm') return makeUserPrincipal('biz_noperm', []);
        return null;
      },
      (h) => registerChatHttp(h, { timeout: () => undefined }),
    );

    // 1. Unauthenticated -> 401
    const unauth = await app.request('http://127.0.0.1/api/chat/attachments', { method: 'POST' });
    expect(unauth.status).toBe(401);

    // 2. Missing conversations.create -> 403
    const noPerm = await app.request('http://127.0.0.1/api/chat/attachments', {
      method: 'POST',
      headers: { 'x-test-user': 'no-perm' },
    });
    expect(noPerm.status).toBe(403);

    // 3. Non-multipart -> 415
    const wrongCt = await app.request('http://127.0.0.1/api/chat/attachments', {
      method: 'POST',
      headers: { 'x-test-user': 'alice', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(wrongCt.status).toBe(415);

    // 4. Valid text upload -> 201
    const form = new FormData();
    form.append('file', new File(['hello staging world'], 'notes.txt', { type: 'text/plain' }));
    const okRes = await app.request('http://127.0.0.1/api/chat/attachments', {
      method: 'POST',
      headers: { 'x-test-user': 'alice' },
      body: form,
    });
    expect(okRes.status).toBe(201);
    const body = (await okRes.json()) as { attachmentId: string; name: string; mediaType: string; size: number };
    expect(body.name).toBe('notes.txt');
    expect(body.mediaType).toBe('text/plain');
    expect(body.size).toBe(Buffer.byteLength('hello staging world'));
    expect(body.attachmentId).toMatch(/^[0-9a-f-]{36}$/i);

    // 5. Valid PNG upload -> 201
    const pngForm = new FormData();
    pngForm.append('file', new File([PNG_1X1], 'pixel.png', { type: 'image/png' }));
    const pngRes = await app.request('http://127.0.0.1/api/chat/attachments', {
      method: 'POST',
      headers: { 'x-test-user': 'alice' },
      body: pngForm,
    });
    expect(pngRes.status).toBe(201);

    // 6. Cross-user theft prevention: Bob cannot read Alice's staged attachment
    const bobErr = await readStagedAttachment({
      root: workspacesDir,
      businessId: bob.businessId,
      attachmentId: body.attachmentId,
    }).catch((e: unknown) => e);
    expect(bobErr).toBeInstanceOf(AppError);
    expect(bobErr).toMatchObject({ code: 'NOT_FOUND' });

    // 7. Unsupported extension -> 400
    const badExtForm = new FormData();
    badExtForm.append('file', new File(['MZ'], 'evil.exe', { type: 'application/octet-stream' }));
    const badExtRes = await app.request('http://127.0.0.1/api/chat/attachments', {
      method: 'POST',
      headers: { 'x-test-user': 'alice' },
      body: badExtForm,
    });
    expect(badExtRes.status).toBe(400);

    // 8. Fake PNG magic bytes -> 400
    const fakePngForm = new FormData();
    fakePngForm.append('file', new File(['not a png'], 'fake.png', { type: 'image/png' }));
    const fakePngRes = await app.request('http://127.0.0.1/api/chat/attachments', {
      method: 'POST',
      headers: { 'x-test-user': 'alice' },
      body: fakePngForm,
    });
    expect(fakePngRes.status).toBe(400);

    // 9. Oversized text file (> 1 MiB) -> 400
    const bigForm = new FormData();
    bigForm.append(
      'file',
      new File([Buffer.alloc(ATTACHMENT_LIMITS.textBytes + 1, 0x61)], 'big.txt', { type: 'text/plain' }),
    );
    const bigRes = await app.request('http://127.0.0.1/api/chat/attachments', {
      method: 'POST',
      headers: { 'x-test-user': 'alice' },
      body: bigForm,
    });
    expect(bigRes.status).toBe(400);

    // 10. O_NOFOLLOW symlink defense in staging dir
    const aliceStageDir = join(workspacesDir, '_staging', sha256Hex(alice.businessId));
    const secretFile = join(workspacesDir, 'secret.txt');
    await writeFile(secretFile, 'top-secret');
    const symId = crypto.randomUUID();
    await symlink(secretFile, join(aliceStageDir, `${symId}.meta.json`));
    const symErr = await readStagedAttachment({
      root: workspacesDir,
      businessId: alice.businessId,
      attachmentId: symId,
    }).catch((e: unknown) => e);
    expect(symErr).toBeInstanceOf(AppError);
    expect(symErr).toMatchObject({ code: 'INVALID_INPUT' });

    // 11. Expired (> 1h) staging file cleanup
    const expiredMeta = join(aliceStageDir, `${body.attachmentId}.meta.json`);
    const expiredData = join(aliceStageDir, `${body.attachmentId}.txt`);
    const oldTime = new Date(Date.now() - 2 * 3_600_000);
    await utimes(expiredMeta, oldTime, oldTime);
    await utimes(expiredData, oldTime, oldTime);
    const cleaned = await cleanupExpiredStagedAttachments({ root: workspacesDir, businessId: alice.businessId });
    expect(cleaned).toBe(2);
  });

  test('startRun consumes staged attachmentIds into conversation-inputs and enforces combined 10 MiB limit', async () => {
    const workspacesDir = await makeTempDir();
    const agentId = newId('agent');
    const runId = newId('run');
    const agentRow = {
      id: agentId,
      slug: 'helper-bot',
      name: 'Helper',
      enabled: true,
      publishedVersion: 1,
    } as Awaited<ReturnType<typeof repo.agents.getAgent>>;

    spies.push(
      spyOn(repo.agents, 'getAgent').mockResolvedValue(agentRow),
      spyOn(repo.access, 'getAgentRelation').mockResolvedValue({
        exists: true,
        isDefault: true,
        ownerBusinessId: alice.businessId,
        canUse: true,
        canMaintain: true,
        organizationVisible: true,
        inactive: false,
      }),
      spyOn(capacityMod, 'requireRunQueueCapacity').mockResolvedValue(undefined),
      spyOn(repo.security, 'listEnabledContentPolicies').mockResolvedValue([]),
      spyOn(repo.chat, 'createConversation').mockResolvedValue({} as never),
      spyOn(repo.chat, 'admitChatRun').mockImplementation(async (_db, inp) => ({
        run: { id: runId, agentId, conversationId: inp.conversationId ?? newId('conversation') } as never,
        conversationId: inp.conversationId ?? newId('conversation'),
        userMessageUuid: crypto.randomUUID(),
      })),
      spyOn(enqueueMod, 'enqueueRunJob').mockResolvedValue(undefined),
      spyOn(repo.audit, 'writeAudit').mockResolvedValue(undefined),
    );

    const staged = await stageAttachmentStream({
      root: workspacesDir,
      businessId: alice.businessId,
      filename: 'spec.md',
      stream: new Blob(['# Plan\nShip Wave 2']).stream(),
      declaredMime: 'text/markdown',
    });

    const ctx = makeRequestContext({
      config: makeTestConfig({ WORKSPACES_DIR: workspacesDir }),
      principal: alice,
    });

    // Valid schema check with attachmentIds only (message null)
    const parsedReq = chatRequestSchema.parse({
      agentId,
      message: null,
      attachmentIds: [staged.id],
    });
    const res = await startRun(alice, parsedReq, ctx);
    expect(res).not.toBeNull();
    expect(res && 'attachments' in res ? res.attachments : undefined).toEqual([
      {
        id: staged.id,
        filename: 'spec.md',
        mimeType: 'text/markdown',
        size: staged.size,
        sha256: staged.sha256,
      },
    ]);

    // File moved into conversation-inputs/<convId>/ and removed from staging
    const convId = res!.conversationId;
    const movedPath = join(
      conversationInputsDir({ root: workspacesDir, slug: 'helper-bot', conversationId: convId }),
      `${staged.id}.md`,
    );
    expect(await Bun.file(movedPath).text()).toBe('# Plan\nShip Wave 2');
    const stageLeft = await stat(join(workspacesDir, '_staging', sha256Hex(alice.businessId), `${staged.id}.md`)).catch(
      () => null,
    );
    expect(stageLeft).toBeNull();

    // Combined > 10 MiB limit across staged PDFs rejected
    const pdfPayload1 = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(6 * 1024 * 1024, 0x20)]);
    const pdfPayload2 = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(5 * 1024 * 1024, 0x20)]);
    const [bigStaged1, bigStaged2] = await Promise.all([
      stageAttachmentStream({
        root: workspacesDir,
        businessId: alice.businessId,
        filename: 'part1.pdf',
        stream: new Blob([pdfPayload1]).stream(),
        declaredMime: 'application/pdf',
      }),
      stageAttachmentStream({
        root: workspacesDir,
        businessId: alice.businessId,
        filename: 'part2.pdf',
        stream: new Blob([pdfPayload2]).stream(),
        declaredMime: 'application/pdf',
      }),
    ]);
    const overErr = await startRun(
      alice,
      {
        agentId,
        message: 'combine',
        attachmentIds: [bigStaged1.id, bigStaged2.id],
      },
      ctx,
    ).catch((e: unknown) => e);
    expect(overErr).toBeInstanceOf(AppError);
    expect(overErr).toMatchObject({ code: 'INVALID_INPUT' });
    expect((overErr as AppError).message).toContain('10 MiB');
  });
});

describe('POST /api/chat/prewarm contract, auth & per-user 5s rate limit', () => {
  test('declares POST /chat/prewarm with 202 status in chatContract', () => {
    const route = getOpenAPIMeta(chatContract.prewarm);
    expect(route?.method).toBe('POST');
    expect(route?.path).toBe('/chat/prewarm');
    expect(route?.successStatus).toBe(202);
  });

  test('enforces object read permissions, publishes to agentport:chat:prewarm, and silently throttles per businessId every 5s', async () => {
    const agentId = newId('agent');
    const convId = newId('conversation');
    const alice = makeUserPrincipal('biz_alice', [
      { permissionId: 'agents.read', scope: 'authorized_agents' },
      { permissionId: 'conversations.read', scope: 'own_data' },
    ]);
    const bob = makeUserPrincipal('biz_bob', [
      { permissionId: 'agents.read', scope: 'authorized_agents' },
      { permissionId: 'conversations.read', scope: 'own_data' },
    ]);

    spies.push(
      spyOn(repo.agents, 'getAgent').mockResolvedValue({
        id: agentId,
        slug: 'analyst',
        enabled: true,
      } as never),
      spyOn(repo.access, 'getAgentRelation').mockImplementation(async (_db, _aid, biz) => ({
        exists: true,
        isDefault: false,
        ownerBusinessId: 'biz_alice',
        canUse: biz === 'biz_alice' || biz === 'biz_bob',
        canMaintain: false,
        organizationVisible: false,
        inactive: false,
      })),
      spyOn(repo.chat, 'getConversation').mockResolvedValue({
        id: convId,
        agentId,
        createdBy: 'biz_alice',
      } as never),
    );

    const published: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    const publish = async (payload: {
      agentId: string;
      userId: string;
      requestedAt: number;
      conversationId?: string | undefined;
    }) => {
      published.push({ channel: CHAT_PREWARM_CHANNEL, payload });
      return true;
    };

    let now = 1_700_000_000_000;
    const aliceCtx = makeRequestContext({ principal: alice });
    const bobCtx = makeRequestContext({ principal: bob });

    // Cross-user conversation read denied with NOT_FOUND
    const crossConvErr = await prewarmChat(bob, { agentId, conversationId: convId }, bobCtx, {
      publish,
      now: () => now,
    }).catch((e: unknown) => e);
    expect(crossConvErr).toBeInstanceOf(AppError);
    expect(crossConvErr).toMatchObject({ code: 'NOT_FOUND' });
    expect(published).toHaveLength(0);

    // Unauthorized user without agents.read denied with NOT_FOUND
    const noAccessUser = makeUserPrincipal('biz_stranger', []);
    const noAccessErr = await prewarmChat(noAccessUser, { agentId }, makeRequestContext({ principal: noAccessUser }), {
      publish,
      now: () => now,
    }).catch((e: unknown) => e);
    expect(noAccessErr).toBeInstanceOf(AppError);
    expect(noAccessErr).toMatchObject({ code: 'NOT_FOUND' });

    // First prewarm accepted & published
    const r1 = await prewarmChat(alice, { agentId, conversationId: convId }, aliceCtx, { publish, now: () => now });
    expect(r1).toEqual({ accepted: true });
    expect(published).toHaveLength(1);
    expect(published[0]).toEqual({
      channel: 'agentport:chat:prewarm',
      payload: { conversationId: convId, agentId, userId: 'biz_alice', requestedAt: now },
    });

    // Second prewarm within 5s silently returns { accepted: false }
    now += 2_000;
    const r2 = await prewarmChat(alice, { agentId, conversationId: convId }, aliceCtx, { publish, now: () => now });
    expect(r2).toEqual({ accepted: false });
    expect(published).toHaveLength(1);

    // Different user (Bob) in same window is NOT throttled by Alice
    const rBob = await prewarmChat(bob, { agentId }, bobCtx, { publish, now: () => now });
    expect(rBob).toEqual({ accepted: true });
    expect(published).toHaveLength(2);

    // Alice after >= 5s cooldown succeeds again
    now += 3_000;
    const r3 = await prewarmChat(alice, { agentId }, aliceCtx, { publish, now: () => now });
    expect(r3).toEqual({ accepted: true });
    expect(published).toHaveLength(3);
  });
});

describe('GET /api/events/stream & shared single-connection user events hub', () => {
  test('multiplexes multiple tabs & users onto 1 Redis subscriber connection with strict user isolation and cleanup', async () => {
    const pubsub = makeFakePubSub();
    const hub = createUserEventsHub({
      createSubscriber: pubsub.createSubscriber,
      getPublisher: () => pubsub.publisher,
    });

    const aliceTab1: UserRealtimeEvent[] = [];
    const aliceTab2: UserRealtimeEvent[] = [];
    const bobTab1: UserRealtimeEvent[] = [];

    const sA1 = hub.subscribe('biz_alice', (ev) => aliceTab1.push(ev));
    const sA2 = hub.subscribe('biz_alice', (ev) => aliceTab2.push(ev));
    const sB1 = hub.subscribe('biz_bob', (ev) => bobTab1.push(ev));
    await Promise.all([sA1.ready, sA2.ready, sB1.ready]);

    // 3 browser tabs across 2 users -> strictly 1 shared Redis subscriber connection
    expect(pubsub.subscriberCreatedCount).toBe(1);
    // Only 1 SUBSCRIBE per distinct businessId
    expect(pubsub.subscribeCalls).toEqual([userEventsChannel('biz_alice'), userEventsChannel('biz_bob')]);
    expect(hub.stats()).toEqual({ users: 2, listeners: 3, hasSubscriber: true });

    // Broadcast to Alice -> both Alice tabs get it, Bob gets nothing
    await hub.publish('biz_alice', { type: 'run_status', conversationId: 'cnv_1', runId: 'run_1', status: 'queued' });
    await hub.publish('biz_alice', { type: 'approval_pending', conversationId: 'cnv_1', runId: 'run_1' });
    await hub.publish('biz_bob', { type: 'notification_unread', count: 3 });

    expect(aliceTab1).toEqual([
      { type: 'run_status', conversationId: 'cnv_1', runId: 'run_1', status: 'queued' },
      { type: 'approval_pending', conversationId: 'cnv_1', runId: 'run_1' },
    ]);
    expect(aliceTab2).toEqual(aliceTab1);
    expect(bobTab1).toEqual([{ type: 'notification_unread', count: 3 }]);

    // Closing Alice tab 1 does NOT unsubscribe Redis channel while tab 2 is open
    sA1.close();
    expect(pubsub.unsubscribeCalls).toEqual([]);
    await hub.publish('biz_alice', { type: 'question_pending', conversationId: 'cnv_1', runId: 'run_1' });
    expect(aliceTab1).toHaveLength(2);
    expect(aliceTab2).toHaveLength(3);

    // Closing Alice tab 2 immediately unsubscribes Alice's channel
    sA2.close();
    expect(pubsub.unsubscribeCalls).toEqual([userEventsChannel('biz_alice')]);
    expect(pubsub.activeChannels()).toEqual([userEventsChannel('biz_bob')]);

    sB1.close();
    expect(pubsub.activeChannels()).toEqual([]);
    hub.close();
  });

  test('GET /api/events/stream enforces 401 auth, sets SSE headers, relays named events + : ping, and cleans up on AbortSignal', async () => {
    const pubsub = makeFakePubSub();
    const hub = createUserEventsHub({
      createSubscriber: pubsub.createSubscriber,
      getPublisher: () => pubsub.publisher,
    });
    const alice = makeUserPrincipal('biz_alice', []);
    const app = createTestApp(
      makeTestConfig(),
      (req) => (req.headers.get('x-test-user') === 'alice' ? alice : null),
      (h) =>
        registerEventsHttp(
          h,
          { timeout: () => undefined },
          { subscribe: (biz, fn) => hub.subscribe(biz, fn), heartbeatMs: 25 },
        ),
    );

    // Unauthenticated -> 401
    const unauth = await app.request('http://127.0.0.1/api/events/stream');
    expect(unauth.status).toBe(401);

    // Authenticated SSE stream
    const ac = new AbortController();
    const res = await app.request(
      new Request('http://127.0.0.1/api/events/stream', {
        headers: { 'x-test-user': 'alice' },
        signal: ac.signal,
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let output = '';
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 2_000;
      while (!output.includes(needle) && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += decoder.decode(chunk.value, { stream: true });
      }
    };

    await readUntil('retry: 3000');
    await hub.publish('biz_alice', { type: 'run_status', conversationId: 'cnv_9', runId: 'run_9', status: 'running' });
    await hub.publish('biz_bob', { type: 'notification_unread', count: 99 });
    await hub.publish('biz_alice', { type: 'notification_unread', count: 4 });
    await readUntil(': ping');

    expect(output).toContain('event: run_status\n');
    expect(output).toContain('"runId":"run_9"');
    expect(output).toContain('event: notification_unread\n');
    expect(output).toContain('"count":4');
    expect(output).not.toContain('"count":99');
    expect(output).toContain(': ping\n\n');

    // AbortSignal immediately unregisters listener & unsubscribes Redis channel
    ac.abort();
    await reader.cancel().catch(() => undefined);
    await Bun.sleep(20);
    expect(hub.stats().listeners).toBe(0);
    expect(pubsub.activeChannels()).toEqual([]);
    hub.close();
  });
});
