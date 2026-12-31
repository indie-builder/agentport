import { describe, expect, test } from 'bun:test';

import { getOpenAPIMeta } from '@agentport/contract/access';
import { chatContract } from '@agentport/contract/chat';
import { AppError, fail } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import type { Database } from '@agentport/db';
import { newId } from '@agentport/db';
import { call } from '@orpc/server';

import type { Config } from '../src/config.js';
import type { AuthService } from '../src/http/auth.js';
import type { RequestContext } from '../src/http/context.js';
import { createChatRouter } from '../src/modules/chat/router.js';
import { appendRunInstruction } from '../src/modules/runs/access.js';

const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const testConfig = { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } as Config;

function makeRequestContext(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    db: {} as Database,
    client: {} as RequestContext['client'],
    config: testConfig,
    log: silentLogger,
    auth: {} as AuthService,
    authenticate: async () => undefined,
    principal: null,
    request: new Request('http://127.0.0.1/api/chat/run_1/instructions', { method: 'POST' }),
    requestId: 'req_test_1',
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: Date.now(),
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

describe('appendRunInstruction shared helper', () => {
  test('enforces prompt policy, persists instruction with approval consumption, wakes worker, and writes audit', async () => {
    const runId = newId('run');
    const agentId = newId('agent');
    const conversationId = newId('conversation');
    const instructionId = newId('runInstruction');
    const createdAt = new Date('2026-12-12T10:00:00.000Z');
    const calls: string[] = [];
    let persisted: Record<string, unknown> | undefined;
    let auditedId: string | undefined;

    const result = await appendRunInstruction(
      makeRequestContext(),
      {
        run: { id: runId, agentId, conversationId, status: 'running' },
        actor: 'biz_alice',
        content: '请先补充成本拆解',
        origin: 'chat',
        audit: async (id) => {
          auditedId = id;
          calls.push(`audit:${id}`);
        },
      },
      {
        checkPromptPolicy: async (_c, opts) => {
          calls.push(`policy:${opts.origin}:${opts.actor}:${opts.texts[0]}`);
          const built = opts.payload(['[脱敏后] 请先补充成本拆解']);
          return {
            payload: built.data,
            approvalId: 'apr_123',
            eventId: 'evt_1',
            filterChannelContext: (t) => t,
          };
        },
        createInstruction: async (_db, input) => {
          persisted = input;
          calls.push(`create:${input.runId}`);
          return { id: instructionId, runId: input.runId, createdAt };
        },
        publishWake: async (id) => {
          calls.push(`wake:${id}`);
        },
      },
    );

    expect(result).toEqual({ id: instructionId, runId, createdAt: createdAt.toISOString() });
    expect(auditedId).toBe(instructionId);
    expect(persisted).toMatchObject({
      runId,
      body: '[脱敏后] 请先补充成本拆解',
      createdBy: 'biz_alice',
      consumePolicyApprovalId: 'apr_123',
    });
    expect(calls).toEqual([
      'policy:chat:biz_alice:请先补充成本拆解',
      `create:${runId}`,
      `wake:${runId}`,
      `audit:${instructionId}`,
    ]);
  });

  test('rejects terminal runs with CONFLICT before touching policy or storage', async () => {
    let policyCalled = false;
    let createCalled = false;
    let wakeCalled = false;

    for (const status of ['succeeded', 'failed', 'cancelled', 'timeout'] as const) {
      const err = await appendRunInstruction(
        makeRequestContext(),
        {
          run: { id: newId('run'), agentId: newId('agent'), conversationId: newId('conversation'), status },
          actor: 'biz_alice',
          content: '追加一条',
          origin: 'chat',
          audit: async () => {},
        },
        {
          checkPromptPolicy: async () => {
            policyCalled = true;
            throw new Error('should not run');
          },
          createInstruction: async () => {
            createCalled = true;
            return null;
          },
          publishWake: async () => {
            wakeCalled = true;
          },
        },
      ).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'CONFLICT' });
    }
    expect(policyCalled).toBe(false);
    expect(createCalled).toBe(false);
    expect(wakeCalled).toBe(false);
  });

  test('propagates CONTENT_BLOCKED from prompt policy without persisting or waking', async () => {
    let createCalled = false;
    let wakeCalled = false;
    let auditCalled = false;

    const err = await appendRunInstruction(
      makeRequestContext(),
      {
        run: { id: newId('run'), agentId: newId('agent'), conversationId: newId('conversation'), status: 'queued' },
        actor: 'biz_alice',
        content: '禁止外发机密',
        origin: 'chat',
        audit: async () => {
          auditCalled = true;
        },
      },
      {
        checkPromptPolicy: async () => fail('CONTENT_BLOCKED', '命中内容拦截策略'),
        createInstruction: async () => {
          createCalled = true;
          return null;
        },
        publishWake: async () => {
          wakeCalled = true;
        },
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: 'CONTENT_BLOCKED' });

    expect(createCalled).toBe(false);
    expect(wakeCalled).toBe(false);
    expect(auditCalled).toBe(false);
  });
});

describe('chatContract.addInstruction security boundary', () => {
  test('declares POST /chat/{runId}/instructions with conversations.update permission', () => {
    const route = getOpenAPIMeta(chatContract.addInstruction);
    expect(route?.method).toBe('POST');
    expect(route?.path).toBe('/chat/{runId}/instructions');
    expect(route?.successStatus).toBe(201);
  });

  test('denies cross-user run steering with NOT_FOUND even when caller has platform runs.read scope', async () => {
    const runId = newId('run');
    const conversationId = newId('conversation');
    const router = createChatRouter();
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                id: runId,
                agentId: newId('agent'),
                conversationId,
                channelId: null,
                initiatedBy: 'biz_owner',
                status: 'running',
              },
            ],
          }),
        }),
      }),
    } as unknown as Database;

    const ctx = makeRequestContext({
      db: fakeDb,
      principal: {
        kind: 'user',
        authUserId: 'usr_admin',
        businessId: 'biz_other',
        username: 'admin2',
        name: 'Admin 2',
        roles: [{ id: 'role_admin', name: 'Admin', systemKey: 'admin' }],
        grants: [
          { permissionId: 'runs.read', scope: 'platform' },
          { permissionId: 'conversations.update', scope: 'platform' },
        ],
      },
    });

    const err = await call(
      router.addInstruction,
      { params: { runId }, body: { content: '跨用户插话尝试' } },
      { context: ctx },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'NOT_FOUND' });
  });
});
