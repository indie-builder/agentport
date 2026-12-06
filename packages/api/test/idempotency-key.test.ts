import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isAppError, sha256Hex } from '@agentport/core';
import { newId } from '@agentport/db';
import { problemSchema } from '@agentport/shared';
import { RedisClient } from 'bun';

import type { RequestContext } from '../src/http/context.js';
import { closeIdempotency, readIdempotencyKey, withIdempotency } from '../src/http/idempotency.js';
import { getKnowledgeQueue, getQueue } from '../src/queue/producer.js';
import { type IdObj, startSuite, T, type TestSuite } from './helpers.js';

const ready = (await T.ready) && (await T.idle);

function mockCtx(redisUrl: string, headersInit?: Record<string, string>): RequestContext {
  return {
    config: { REDIS_URL: redisUrl } as RequestContext['config'],
    request: new Request('http://localhost/api/test', { method: 'POST', headers: headersInit }),
    responseHeaders: new Headers(),
    log: { warn: () => undefined } as unknown as RequestContext['log'],
  } as unknown as RequestContext;
}

describe.skipIf(!ready)('Idempotency-Key unit & HTTP e2e', () => {
  let s: TestSuite;
  let knowledgeDir: string;
  let embUrl: string;
  let redis: RedisClient;
  const createdKeys: string[] = [];
  const knowledgeJobIds: string[] = [];

  const trackKey = (scope: string, actor: string, key: string) => {
    createdKeys.push(`http:idem:${scope}:${actor}:${sha256Hex(key)}`);
    return key;
  };

  beforeAll(async () => {
    knowledgeDir = await mkdtemp(join(tmpdir(), 'idem-test-'));
    s = await startSuite({ KNOWLEDGE_DIR: knowledgeDir, RATE_LIMIT_DISABLED: '1' });
    embUrl = s.mock('/embeddings', () => Response.json({ data: [] }));
    redis = new RedisClient(s.cfg.REDIS_URL);
  });

  afterAll(async () => {
    await T.rmJobs(getQueue(), s.tr.runs);
    await T.rmJobs(getKnowledgeQueue(), knowledgeJobIds);
    if (createdKeys.length > 0) await redis.del(...createdKeys).catch(() => undefined);
    closeIdempotency();
    redis.close();
    await s.close();
    await rm(knowledgeDir, { recursive: true, force: true });
  });

  it('1. readIdempotencyKey 校验空值、超长与控制字符', () => {
    expect(readIdempotencyKey(mockCtx(s.cfg.REDIS_URL))).toBeUndefined();
    expect(readIdempotencyKey(mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': 'custom_key-123' }))).toBe(
      'custom_key-123',
    );
    expect(readIdempotencyKey(mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': 'a'.repeat(200) }))).toBe('a'.repeat(200));

    for (const badKey of ['', 'a'.repeat(201), 'bad\x7fkey']) {
      let caught: unknown;
      try {
        readIdempotencyKey(mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': badKey }));
      } catch (err) {
        caught = err;
      }
      expect(isAppError(caught)).toBe(true);
      if (isAppError(caught)) {
        expect(caught.code).toBe('INVALID_INPUT');
        expect(caught.status).toBe(400);
        expect(caught.path).toBe('/headers/idempotency-key');
      }
    }
  });

  it('2. withIdempotency 处理并发冲突与失败释放重试', async () => {
    const key = trackKey('unit.test', 'u_1', T.u('unit-idem'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runs = 0;

    const first = withIdempotency(
      mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': key }),
      { scope: 'unit.test', actor: 'u_1', payload: { x: 1 } },
      async () => {
        runs += 1;
        await gate;
        return { ok: true, runs };
      },
    );

    // Wait briefly until first acquires Redis NX lock.
    const redisKey = `http:idem:unit.test:u_1:${sha256Hex(key)}`;
    for (let i = 0; i < 20 && (await redis.get(redisKey)) === null; i += 1) await Bun.sleep(10);

    let inflightErr: unknown;
    try {
      await withIdempotency(
        mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': key }),
        { scope: 'unit.test', actor: 'u_1', payload: { x: 1 } },
        async () => ({ ok: false }),
      );
    } catch (err) {
      inflightErr = err;
    }
    expect(isAppError(inflightErr)).toBe(true);
    if (isAppError(inflightErr)) {
      expect(inflightErr.code).toBe('CONFLICT');
      expect(inflightErr.status).toBe(409);
    }

    release();
    expect(await first).toEqual({ ok: true, runs: 1 });

    // Failure releases the lock so immediate retry succeeds.
    const failKey = trackKey('unit.fail', 'u_1', T.u('unit-fail'));
    await expect(
      withIdempotency(
        mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': failKey }),
        { scope: 'unit.fail', actor: 'u_1', payload: { x: 2 } },
        async () => {
          throw new Error('boom');
        },
      ),
    ).rejects.toThrow('boom');

    const retryCtx = mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': failKey });
    const retried = await withIdempotency(
      retryCtx,
      { scope: 'unit.fail', actor: 'u_1', payload: { x: 2 } },
      async () => ({ recovered: true }),
    );
    expect(retried).toEqual({ recovered: true });
    expect(retryCtx.responseHeaders.get('idempotency-replayed')).toBeNull();

    // CAS lock ownership: if lock expires and is replaced by another owner, old failure must not delete the new lock,
    // and old late completion must not overwrite the new owner's lock/result.
    const casFailKey = trackKey('unit.cas.fail', 'u_1', T.u('unit-cas-fail'));
    const casFailRedisKey = `http:idem:unit.cas.fail:u_1:${sha256Hex(casFailKey)}`;
    let releaseFail!: () => void;
    const failGate = new Promise<void>((resolve) => {
      releaseFail = resolve;
    });
    const staleFail = withIdempotency(
      mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': casFailKey }),
      { scope: 'unit.cas.fail', actor: 'u_1', payload: { x: 3 } },
      async () => {
        await failGate;
        throw new Error('stale-boom');
      },
    );
    for (let i = 0; i < 20 && (await redis.get(casFailRedisKey)) === null; i += 1) await Bun.sleep(10);
    const replacementLock = JSON.stringify({ state: 'in_progress', requestHash: 'other', owner: 'new-owner-1' });
    await redis.set(casFailRedisKey, replacementLock, 'EX', 60);
    releaseFail();
    await expect(staleFail).rejects.toThrow('stale-boom');
    expect(await redis.get(casFailRedisKey)).toBe(replacementLock);

    const casDoneKey = trackKey('unit.cas.done', 'u_1', T.u('unit-cas-done'));
    const casDoneRedisKey = `http:idem:unit.cas.done:u_1:${sha256Hex(casDoneKey)}`;
    let releaseDone!: () => void;
    const doneGate = new Promise<void>((resolve) => {
      releaseDone = resolve;
    });
    const staleDone = withIdempotency(
      mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': casDoneKey }),
      { scope: 'unit.cas.done', actor: 'u_1', payload: { x: 4 } },
      async () => {
        await doneGate;
        return { stale: true };
      },
    );
    for (let i = 0; i < 20 && (await redis.get(casDoneRedisKey)) === null; i += 1) await Bun.sleep(10);
    const replacementDone = JSON.stringify({ state: 'in_progress', requestHash: 'other', owner: 'new-owner-2' });
    await redis.set(casDoneRedisKey, replacementDone, 'EX', 60);
    releaseDone();
    expect(await staleDone).toEqual({ stale: true });
    expect(await redis.get(casDoneRedisKey)).toBe(replacementDone);
  });

  it('3. POST /api/chat 幂等重放、payload 冲突与非法 key 校验（RATE_LIMIT_DISABLED=1 下仍生效）', async () => {
    const a = await s.agent();
    const key = trackKey('chat.start', T.admin, T.u('chat-idem'));
    const cli = s.with({ 'Idempotency-Key': key });
    const body = { agentId: a.id, message: '你好，幂等测试' };

    const res1 = await cli.raw('POST', 'chat', body, 202);
    const data1 = res1.json<{ runId: string; conversationId: string }>();
    s.tr.runs.push(data1.runId);
    expect(res1.headers.get('Idempotency-Replayed')).toBeNull();

    // Replay with identical payload returns same run & conversation and Idempotency-Replayed: true.
    const res2 = await cli.raw('POST', 'chat', body, 202);
    const data2 = res2.json<{ runId: string; conversationId: string }>();
    expect(data2).toEqual(data1);
    expect(res2.headers.get('Idempotency-Replayed')).toBe('true');

    const runRows = await s.sql<{ id: string }>('select id from agent_runs where conversation_id = $1', [
      data1.conversationId,
    ]);
    expect(runRows).toHaveLength(1);

    // Same key with different payload returns 409 CONFLICT.
    await s.with({ 'Idempotency-Key': key }).prob('POST', 'chat', 'CONFLICT', {
      agentId: a.id,
      message: '不同的消息内容',
    });

    // Invalid key lengths return 400 INVALID_INPUT.
    await s.with({ 'Idempotency-Key': '' }).prob('POST', 'chat', 'INVALID_INPUT', body);
    await s.with({ 'Idempotency-Key': 'k'.repeat(201) }).prob('POST', 'chat', 'INVALID_INPUT', body);
  });

  it('4. POST /api/knowledge/bases/:id/documents/manual 幂等重放与 payload 冲突', async () => {
    const profile = await s.post<IdObj>('knowledge/model-profiles', {
      kind: 'embedding',
      name: T.u('idem-emb'),
      endpointUrl: embUrl,
      model: 'test-emb',
    });
    s.tr.profiles.push(profile.id);
    const base = await s.post<IdObj>('knowledge/bases', {
      slug: T.u('idem-kb'),
      name: '幂等测试知识库',
      embeddingProfileId: profile.id,
    });
    s.tr.bases.push(base.id);

    const key = trackKey('knowledge.manual', T.admin, T.u('kb-manual-idem'));
    const cli = s.with({ 'Idempotency-Key': key });
    const path = `knowledge/bases/${base.id}/documents/manual`;
    const body = { title: '幂等手写文档', content: '# 标题\n\n正文内容' };

    const res1 = await cli.raw('POST', path, body, 202);
    const data1 = res1.json<{ documentId: string; jobId: string }>();
    knowledgeJobIds.push(data1.jobId);
    expect(res1.headers.get('Idempotency-Replayed')).toBeNull();

    const res2 = await cli.raw('POST', path, body, 202);
    const data2 = res2.json<{ documentId: string; jobId: string }>();
    expect(data2).toEqual(data1);
    expect(res2.headers.get('Idempotency-Replayed')).toBe('true');

    const docs = await s.sql<{ id: string }>('select id from knowledge_documents where base_id = $1', [base.id]);
    expect(docs).toHaveLength(1);

    await cli.prob('POST', path, 'CONFLICT', { title: '幂等手写文档', content: '修改后的正文' });
  });

  it('5. POST /api/memory-reviews 放宽为通用 1..200 非空字符串并保持去重', async () => {
    const rev = await s.account('admin');
    const a = await s.agent();
    const cid = await s.conv(a.id, '记忆审核幂等测试', rev.businessId);
    const msgId = newId('message');
    await s.sql('insert into messages (id, conversation_id, role, content) values ($1, $2, $3, $4::jsonb)', [
      msgId,
      cid,
      'user',
      JSON.stringify({ type: 'text', text: '请记住我偏好简洁答复' }),
    ]);

    const nonUuidKey = `review-non-uuid-${T.u('mr')}`;
    const cli = rev.api.with({ 'Idempotency-Key': nonUuidKey });
    const req = {
      modelAgentId: a.id,
      target: { kind: 'personal' },
      sources: [{ conversationId: cid }],
    };

    const res1 = await cli.raw('POST', 'memory-reviews', req, 202);
    const data1 = res1.json<{ runId: string }>();
    s.tr.runs.push(data1.runId);
    expect(res1.headers.get('Idempotency-Replayed')).toBeNull();

    const res2 = await cli.raw('POST', 'memory-reviews', req, 202);
    const data2 = res2.json<{ runId: string }>();
    expect(data2.runId).toBe(data1.runId);
    expect(res2.headers.get('Idempotency-Replayed')).toBe('true');

    await cli.prob('POST', 'memory-reviews', 'CONFLICT', {
      ...req,
      instruction: '不同的审核指令',
    });

    const tooLong = await rev.api.with({ 'Idempotency-Key': 'm'.repeat(201) }).raw('POST', 'memory-reviews', req, 400);
    expect(problemSchema.parse(tooLong.json()).code).toBe('INVALID_INPUT');
  });

  it('6. withIdempotency 在 fn() 期间连接断开后自动重连提交与释放锁', async () => {
    const okKey = trackKey('unit.reconnect.ok', 'u_1', T.u('reconnect-ok'));
    let okRuns = 0;
    const firstOk = await withIdempotency(
      mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': okKey }),
      { scope: 'unit.reconnect.ok', actor: 'u_1', payload: { step: 1 } },
      async () => {
        okRuns += 1;
        closeIdempotency();
        return { ok: true, okRuns };
      },
    );
    expect(firstOk).toEqual({ ok: true, okRuns: 1 });

    const replayCtx = mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': okKey });
    const replayed = await withIdempotency(
      replayCtx,
      { scope: 'unit.reconnect.ok', actor: 'u_1', payload: { step: 1 } },
      async () => {
        okRuns += 1;
        return { ok: false, okRuns };
      },
    );
    expect(replayed).toEqual({ ok: true, okRuns: 1 });
    expect(replayCtx.responseHeaders.get('idempotency-replayed')).toBe('true');

    const failKey = trackKey('unit.reconnect.fail', 'u_1', T.u('reconnect-fail'));
    await expect(
      withIdempotency(
        mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': failKey }),
        { scope: 'unit.reconnect.fail', actor: 'u_1', payload: { step: 2 } },
        async () => {
          closeIdempotency();
          throw new Error('disconnect-boom');
        },
      ),
    ).rejects.toThrow('disconnect-boom');

    const retryCtx = mockCtx(s.cfg.REDIS_URL, { 'Idempotency-Key': failKey });
    const retried = await withIdempotency(
      retryCtx,
      { scope: 'unit.reconnect.fail', actor: 'u_1', payload: { step: 2 } },
      async () => ({ recovered: true }),
    );
    expect(retried).toEqual({ recovered: true });
    expect(retryCtx.responseHeaders.get('idempotency-replayed')).toBeNull();
  });
});
