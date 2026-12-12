import { describe, expect, test } from 'bun:test';

import { encryptSecrets } from '@agentport/core';
import { createServiceLogger } from '@agentport/core/logger';
import type { Database } from '@agentport/db';
import type * as S from '@agentport/shared';
import type { Queue } from 'bullmq';

import { resolveBackgroundProviderEnv } from '../src/background-provider.js';
import { nextLongDeferDelayMs } from '../src/knowledge/queue.js';
import { runShutdown } from '../src/queue-worker.js';
import { runtimeBuildReenqueuePayload } from '../src/runtime-environments/lifecycle.js';
import { enqueueRun } from '../src/scheduling/scheduler.js';

const silentLogger = createServiceLogger({ service: 'worker', env: 'test', version: '0.0.0', level: 'silent' });
const neverSettles = () => new Promise<void>(() => undefined);

async function expectRejectMessage(promise: Promise<unknown>, expectedSubstring: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toContain(expectedSubstring);
}

describe('runShutdown', () => {
  test('always closes database and logs warning even when workers time out', async () => {
    let dbClosed = 0;
    const warnings: Array<{ message: string; details?: Record<string, unknown> }> = [];
    const errors: Array<{ label: string; err: unknown }> = [];

    const code = await runShutdown({
      abort: () => undefined,
      logError: (label, err) => errors.push({ label, err }),
      logWarn: (message, details) => warnings.push({ message, ...(details ? { details } : {}) }),
      workers: [['hanging worker', neverSettles]],
      provider: ['sandbox provider', async () => undefined],
      steps: [['step', async () => undefined]],
      finalSteps: [['final', async () => undefined]],
      database: [
        'postgres connections',
        async () => {
          dbClosed += 1;
        },
      ],
      runsTimeoutMs: 10,
      stepTimeoutMs: 20,
      databaseTimeoutMs: 100,
    });

    expect(code).toBe(0);
    expect(dbClosed).toBe(1);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      {
        message: 'prior shutdown steps timed out before closing database',
        details: { workersTimedOut: true, stepsTimedOut: false, finalStepsTimedOut: false },
      },
    ]);
  });

  test('always closes database when steps or finalSteps time out or throw', async () => {
    let dbClosed = 0;
    const warnings: string[] = [];
    const errors: string[] = [];

    const code = await runShutdown({
      abort: () => undefined,
      logError: (label) => errors.push(label),
      logWarn: (message) => warnings.push(message),
      workers: [['worker', async () => undefined]],
      provider: ['sandbox provider', async () => undefined],
      steps: [['hanging step', neverSettles]],
      finalSteps: [
        ['failing final', async () => Promise.reject(new Error('boom'))],
        ['hanging final', neverSettles],
      ],
      database: [
        'postgres connections',
        async () => {
          dbClosed += 1;
        },
      ],
      runsTimeoutMs: 20,
      stepTimeoutMs: 10,
      databaseTimeoutMs: 100,
    });

    expect(code).toBe(1);
    expect(dbClosed).toBe(1);
    expect(errors).toEqual(['failing final']);
    expect(warnings).toEqual(['prior shutdown steps timed out before closing database']);
  });

  test('closes database without timeout warning when all steps complete cleanly', async () => {
    let dbClosed = 0;
    const warnings: string[] = [];

    const code = await runShutdown({
      abort: () => undefined,
      logError: () => undefined,
      logWarn: (message) => warnings.push(message),
      workers: [['worker', async () => undefined]],
      provider: ['sandbox provider', async () => undefined],
      steps: [['step', async () => undefined]],
      finalSteps: [['final', async () => undefined]],
      database: [
        'postgres connections',
        async () => {
          dbClosed += 1;
        },
      ],
    });

    expect(code).toBe(0);
    expect(dbClosed).toBe(1);
    expect(warnings).toEqual([]);
  });
});

describe('nextLongDeferDelayMs', () => {
  test('uses bounded jittered progressive backoff instead of tight 1s spin', () => {
    expect(nextLongDeferDelayMs(0, 0)).toBe(2_000);
    expect(nextLongDeferDelayMs(0, 1)).toBe(2_500);
    expect(nextLongDeferDelayMs(1, 0)).toBe(4_000);
    expect(nextLongDeferDelayMs(1, 1)).toBe(5_000);
    expect(nextLongDeferDelayMs(2, 0)).toBe(8_000);
    expect(nextLongDeferDelayMs(3, 0)).toBe(16_000);
    expect(nextLongDeferDelayMs(4, 0)).toBe(30_000);
    expect(nextLongDeferDelayMs(10, 1)).toBe(37_500);
  });
});

describe('enqueueRun transient error handling', () => {
  const jobPayload = { runId: 'run_test_1', agentId: 'agt_1', conversationId: 'conv_1', prompt: 'hello' };
  const sched = { id: 'sch_1', name: 'Daily report', executeAsBusinessId: 'biz_1' };

  test('rethrows transient Redis error instead of swallowing it', async () => {
    let getCalls = 0;
    const queue = {
      getJob: async () => {
        getCalls += 1;
        throw new Error('ECONNREFUSED redis unavailable');
      },
      add: async () => {
        throw new Error('should not reach add');
      },
    } as unknown as Pick<Queue<S.AgentRunJob>, 'getJob' | 'add'>;

    await expectRejectMessage(
      enqueueRun({} as Database, silentLogger, queue, jobPayload, sched, false),
      'ECONNREFUSED redis unavailable',
    );
    expect(getCalls).toBe(4);
  });

  test('rethrows enqueue error after marking run failed and only notifies on final attempt', async () => {
    let addCalls = 0;
    let notificationsInserted = 0;
    const fakeDb = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          update: () => ({
            set: () => ({
              where: () => ({
                returning: async () => [
                  {
                    id: jobPayload.runId,
                    agentId: jobPayload.agentId,
                    conversationId: jobPayload.conversationId,
                    channelId: null,
                    initiatedBy: null,
                    metadata: {},
                  },
                ],
              }),
            }),
          }),
        }),
      insert: () => ({
        values: async () => {
          notificationsInserted += 1;
          return [];
        },
      }),
    } as unknown as Database;

    const queue = {
      getJob: async () => undefined,
      add: async () => {
        addCalls += 1;
        throw new Error('LOADING Redis is loading the dataset in memory');
      },
    } as unknown as Pick<Queue<S.AgentRunJob>, 'getJob' | 'add'>;

    await expectRejectMessage(
      enqueueRun(fakeDb, silentLogger, queue, jobPayload, sched, false),
      'LOADING Redis is loading the dataset in memory',
    );
    expect(addCalls).toBe(3);
    expect(notificationsInserted).toBe(0);

    await expectRejectMessage(
      enqueueRun(fakeDb, silentLogger, queue, jobPayload, sched, true),
      'LOADING Redis is loading the dataset in memory',
    );
    expect(notificationsInserted).toBe(1);
  });

  test('resolves when run job becomes active in queue', async () => {
    let added = false;
    const queue = {
      getJob: async () => (added ? { getState: async () => 'waiting', remove: async () => undefined } : undefined),
      add: async () => {
        added = true;
        return {} as never;
      },
    } as unknown as Pick<Queue<S.AgentRunJob>, 'getJob' | 'add'>;

    await enqueueRun({} as Database, silentLogger, queue, jobPayload, sched, true);
    expect(added).toBe(true);
  });
});

describe('runtimeBuildReenqueuePayload', () => {
  test('preserves autoPublishIfOnlineVersionId when present and omits when absent', () => {
    expect(
      runtimeBuildReenqueuePayload('rtev_new', { versionId: 'rtev_new', autoPublishIfOnlineVersionId: 'rtev_old' }),
    ).toEqual({
      versionId: 'rtev_new',
      autoPublishIfOnlineVersionId: 'rtev_old',
    });
    expect(runtimeBuildReenqueuePayload('rtev_manual', { versionId: 'rtev_manual' })).toEqual({
      versionId: 'rtev_manual',
    });
    expect(runtimeBuildReenqueuePayload('rtev_lost', null)).toEqual({
      versionId: 'rtev_lost',
    });
  });
});

describe('resolveBackgroundProviderEnv', () => {
  const secretKey = Buffer.alloc(32, 7).toString('base64url');
  const dbWithProviders = (rows: Array<Record<string, unknown>>) =>
    ({
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => rows,
          }),
        }),
      }),
    }) as unknown as Database;

  test('resolves active DB provider credentials for matching model and falls back when unmatched', async () => {
    const encrypted = await encryptSecrets({ credential: 'sk-provider-123' }, secretKey);
    const db = dbWithProviders([
      {
        id: 'mpr_1',
        name: 'primary',
        protocol: 'anthropic_messages',
        baseUrl: 'http://127.0.0.1:4010/',
        credentialEncrypted: encrypted,
        models: ['claude-sonnet-4-5'],
        priority: 1,
        enabled: true,
        monthlyBudgetUsd: null,
      },
    ]);

    expect(
      await resolveBackgroundProviderEnv(db, 'claude-sonnet-4-5', {
        secretKey,
        nodeEnv: 'production',
        allowlist: '127.0.0.1:4010',
      }),
    ).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:4010',
      ANTHROPIC_AUTH_TOKEN: 'sk-provider-123',
      ANTHROPIC_API_KEY: '',
    });

    expect(
      await resolveBackgroundProviderEnv(db, 'other-model', {
        secretKey,
        nodeEnv: 'production',
        allowlist: '127.0.0.1:4010',
      }),
    ).toBeUndefined();

    await expectRejectMessage(
      resolveBackgroundProviderEnv(db, 'claude-sonnet-4-5', {
        secretKey,
        nodeEnv: 'production',
        allowlist: '',
      }),
      'Matching model providers are unavailable',
    );
  });
});
