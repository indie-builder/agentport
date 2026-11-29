import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import { createDb, newId, repo, schema } from '@agentport/db';
import { eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import { MESSAGES_NOT_SAVED_ERROR } from '../src/messages.js';
import { createIsolatedDatabase } from './isolated-db.js';

const mocks = {
  queueAdd: mock(),
  waitUntilReady: mock(async () => undefined),
  waitUntilFinished: mock(async () => undefined),
  checkAccess: mock(async () => ({
    denial: null,
    grants: [{ permissionId: 'eval.read' as const, scope: 'owned_agents' as const }],
  })),
};

const runAccessActual = await import('../src/runs/run-access.js');
mock.module('../src/runs/run-access.js', () => ({
  ...runAccessActual,
  loadUserAgentAccess: mocks.checkAccess,
}));

mock.module('bullmq', () => ({
  createBunRedisClient: () => ({ quit: async () => undefined }),
  Queue: class {
    add = mocks.queueAdd;
    close = mock(async () => undefined);
  },
  QueueEvents: class {
    on = mock();
    close = mock(async () => undefined);
    waitUntilReady = mocks.waitUntilReady;
  },
  UnrecoverableError: class UnrecoverableError extends Error {},
}));

let judgeError = 'judge unavailable';
let judgeCalls = 0;
let judgePrompts: string[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: (params: { prompt: string }) => {
    judgeCalls += 1;
    judgePrompts.push(params.prompt);
    throw new Error(judgeError);
  },
}));

const { executeEvalRun, EVAL_FAILURE_PUBLIC_MESSAGE } = await import('../src/eval-runner.js');
const { handleEvalJobFailed, runEvalJob } = await import('../src/eval-job.js');
const { UnrecoverableError } = await import('bullmq');

const isolated = await createIsolatedDatabase('worker_eval_write');
const dbHandle = createDb(isolated?.url ?? '');
const { db } = dbHandle;

const logs: string[] = [];
const logger = {
  info: () => undefined,
  warn: () => undefined,
  error: (...args: unknown[]) => {
    logs.push(inspect(args, { depth: 6 }));
  },
  debug: () => undefined,
} as unknown as Logger;

const RESULT_SECRET = `sk-live-eval-result-${crypto.randomUUID()}`;
const FINISH_SECRET = `sk-live-eval-finish-${crypto.randomUUID()}`;

type CaseInput = {
  name: string;
  prompt: string;
  expectation: string;
  judgeMode?: 'contains' | 'llm';
};
const evalBusinessId = 'eval-write-owner';

async function seed(cases: CaseInput[]) {
  const agentId = newId('agent');
  await db.insert(schema.agents).values({
    id: agentId,
    slug: `eval-write-${crypto.randomUUID().slice(0, 8)}`,
    name: 'eval-write',
    model: 'test',
    createdBy: evalBusinessId,
    ownerBusinessId: evalBusinessId,
  });
  const snapshot = cases.map((testCase) => ({
    id: newId('evalCase'),
    ...testCase,
    judgeMode: testCase.judgeMode ?? 'contains',
  }));
  await db
    .insert(schema.evalCases)
    .values(snapshot.map((testCase) => ({ ...testCase, agentId, createdBy: evalBusinessId })));
  const evalRunId = newId('evalRun');
  await db.insert(schema.evalRuns).values({
    id: evalRunId,
    agentId,
    status: 'running',
    total: snapshot.length,
    caseSnapshot: snapshot,
    createdBy: evalBusinessId,
  });
  return { agentId, evalRunId, snapshot };
}

async function addPolicy(
  agentId: string,
  direction: 'inbound' | 'outbound',
  action: 'block' | 'redact' = 'block',
  pattern = 'nothing-matches',
) {
  await db.insert(schema.contentPolicies).values({
    id: newId('contentPolicy'),
    name: `eval-${direction}`,
    direction,
    action,
    matchType: 'keyword',
    pattern,
    agentId,
    createdBy: evalBusinessId,
  });
}

async function completeRun(data: { runId: string; conversationId: string; prompt: string }) {
  await db
    .update(schema.agentRuns)
    .set({ status: 'succeeded', endedAt: new Date() })
    .where(eq(schema.agentRuns.id, data.runId));
  await db.insert(schema.messages).values({
    id: newId('message'),
    conversationId: data.conversationId,
    role: 'assistant',
    content: { type: 'text', text: `reply:${data.prompt}` },
    runId: data.runId,
  });
}

function expectNoSqlLeak(text: string, secret: string): void {
  expect(text).not.toContain(secret);
  expect(text).not.toMatch(/Failed query/i);
  expect(text).not.toMatch(/params:/i);
  expect(text).not.toContain('messages');
}

describe.skipIf(isolated === null)('eval result persistence against a real database', () => {
  beforeAll(async () => {
    await dbHandle.client.unsafe(`
      create or replace function eval_result_write_fault() returns trigger language plpgsql as $fn$
      begin
        if new.case_snapshot->>'name' = 'fault' then
          raise exception 'forced eval result write failure %', '${RESULT_SECRET}';
        end if;
        return new;
      end;
      $fn$
    `);
    await dbHandle.client.unsafe(`
      create trigger eval_result_write_fault
      before insert on eval_results
      for each row execute function eval_result_write_fault()
    `);
  });

  beforeEach(() => {
    logs.length = 0;
    judgeError = 'judge unavailable';
    judgeCalls = 0;
    judgePrompts = [];
    mocks.queueAdd.mockReset();
    mocks.waitUntilFinished.mockReset().mockResolvedValue(undefined);
    mocks.queueAdd.mockImplementation(async (_name, data) => {
      await completeRun(data);
      return { waitUntilFinished: mocks.waitUntilFinished };
    });
  });

  afterAll(async () => {
    await dbHandle.client.close();
    await isolated?.close();
  });

  it('persists snapshot results through the real repo and succeeds the batch', async () => {
    const { evalRunId, snapshot } = await seed([
      { name: 'alpha', prompt: 'prompt-alpha', expectation: 'reply:prompt-alpha' },
      { name: 'beta', prompt: 'prompt-beta', expectation: 'reply:prompt-beta' },
    ]);

    await executeEvalRun({ db, logger, redisUrl: 'redis://unused', evalRunId });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'succeeded', passed: 2, error: null });
    expect(
      detail?.results.map((result) => ({
        caseId: result.caseId,
        passed: result.passed,
        output: result.output,
      })),
    ).toEqual(
      snapshot.map((testCase) => ({
        caseId: testCase.id,
        passed: true,
        output: `reply:${testCase.prompt}`,
      })),
    );
    const rawRunIds = detail?.results.map((result) => result.runId) ?? [];
    expect(rawRunIds).toHaveLength(2);
    const runIds = rawRunIds.filter((runId): runId is string => runId !== null);
    expect(runIds).toHaveLength(2);
    const runs = await db
      .select({ id: schema.agentRuns.id })
      .from(schema.agentRuns)
      .where(inArray(schema.agentRuns.id, runIds));
    expect(runs).toHaveLength(2);
  });

  it('fails the batch on a real result insert failure without inflating passed', async () => {
    const { evalRunId } = await seed([
      { name: 'ok', prompt: 'prompt-ok', expectation: 'reply:prompt-ok' },
      { name: 'fault', prompt: 'prompt-fault', expectation: 'reply:prompt-fault' },
      { name: 'after', prompt: 'prompt-after', expectation: 'reply:prompt-after' },
    ]);

    await executeEvalRun({ db, logger, redisUrl: 'redis://unused', evalRunId });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun.status).toBe('failed');
    expect(detail?.evalRun.passed).toBe(1);
    expect(detail?.evalRun.error).toBe(EVAL_FAILURE_PUBLIC_MESSAGE);
    expect(detail?.evalRun.error).not.toContain(RESULT_SECRET);
    expect(detail?.evalRun.error).not.toMatch(/Failed query|params:|eval_results/);
    expect(logs.join('\n')).not.toContain(RESULT_SECRET);
    expect(logs.join('\n')).not.toMatch(/Failed query|params:/);
    expect(detail?.results).toHaveLength(1);
    expect(detail?.results[0]).toMatchObject({ name: 'ok', passed: true });
    expect(mocks.queueAdd).toHaveBeenCalledTimes(2);
  });

  it('redacts a case-level messages insert failure from the persisted result output', async () => {
    const secret = `sk-live-eval-message-${crypto.randomUUID()}`;
    const prompt = `prompt-message-${secret}`;
    const { evalRunId } = await seed([
      { name: 'message-fault', prompt, expectation: 'reply:never' },
    ]);
    const functionName = `eval_message_fault_${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}`;
    await dbHandle.client.unsafe(`
      create or replace function ${functionName}() returns trigger language plpgsql as $fn$
      begin
        if new.content->>'text' = '${prompt}' then
          raise exception 'forced message insert failure';
        end if;
        return new;
      end;
      $fn$
    `);
    await dbHandle.client.unsafe(`
      create trigger ${functionName}
      before insert on messages
      for each row execute function ${functionName}()
    `);
    try {
      await executeEvalRun({ db, logger, redisUrl: 'redis://unused', evalRunId });
    } finally {
      await dbHandle.client.unsafe(`drop trigger if exists ${functionName} on messages`);
      await dbHandle.client.unsafe(`drop function if exists ${functionName}()`);
    }

    expect(mocks.queueAdd).not.toHaveBeenCalled();
    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'failed', passed: 0, error: null });
    expect(detail?.results).toHaveLength(1);
    const output = detail?.results[0]?.output ?? '';
    expect(output).toBe(EVAL_FAILURE_PUBLIC_MESSAGE);
    expectNoSqlLeak(output, secret);
  });

  it('fails the case when a succeeded run reports unpersisted messages', async () => {
    const marker = `succeeded；${MESSAGES_NOT_SAVED_ERROR}：Failed query: insert into "messages" values ($1)`;
    const { evalRunId } = await seed([
      { name: 'unsaved', prompt: 'prompt-unsaved', expectation: 'reply:prompt-unsaved' },
    ]);
    mocks.queueAdd.mockImplementationOnce(async (_name, data) => {
      await db
        .update(schema.agentRuns)
        .set({ status: 'succeeded', endedAt: new Date(), error: marker })
        .where(eq(schema.agentRuns.id, data.runId));
      return { waitUntilFinished: mocks.waitUntilFinished };
    });

    await executeEvalRun({ db, logger, redisUrl: 'redis://unused', evalRunId });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'failed', passed: 0, error: null });
    expect(detail?.results[0]).toMatchObject({ passed: false });
    const output = detail?.results[0]?.output ?? '';
    expect(output).toBe(MESSAGES_NOT_SAVED_ERROR);
    expect(output).not.toMatch(/insert|select|\$1|Failed query/i);
  });

  it('does not fail a case when the sentence appears without the composite marker', async () => {
    const { evalRunId } = await seed([
      { name: 'mention', prompt: 'prompt-mention', expectation: 'reply:prompt-mention' },
    ]);
    mocks.queueAdd.mockImplementationOnce(async (_name, data) => {
      await completeRun(data);
      await db
        .update(schema.agentRuns)
        .set({ error: 'succeeded；some other error 消息未保存，产出未发布 mention' })
        .where(eq(schema.agentRuns.id, data.runId));
      return { waitUntilFinished: mocks.waitUntilFinished };
    });

    await executeEvalRun({ db, logger, redisUrl: 'redis://unused', evalRunId });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'succeeded', passed: 1 });
    expect(detail?.results[0]).toMatchObject({
      passed: true,
      output: 'reply:prompt-mention',
    });
  });

  it('keeps an ordinary case failure readable instead of the public database message', async () => {
    const { evalRunId } = await seed([
      { name: 'domain', prompt: 'prompt-domain', expectation: 'reply:prompt-domain' },
    ]);
    mocks.queueAdd.mockRejectedValueOnce(new Error('run queue unavailable'));

    await executeEvalRun({ db, logger, redisUrl: 'redis://unused', evalRunId });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'failed', passed: 0, error: null });
    expect(detail?.results[0]?.output).toBe('run queue unavailable');
  });

  it('keeps the agent output when the llm judge throws and redacts the reason', async () => {
    const secret = `sk-live-eval-judge-${crypto.randomUUID()}`;
    judgeError = `judge failed ${secret}`;
    const { evalRunId } = await seed([
      {
        name: 'judge-fault',
        prompt: 'prompt-judge',
        expectation: 'reply:prompt-judge',
        judgeMode: 'llm',
      },
    ]);

    await executeEvalRun({
      db,
      logger,
      redisUrl: 'redis://unused',
      evalRunId,
      judgeConfig: { knowledgeDir: tmpdir(), evalJudgeModel: 'judge-test' },
    });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'failed', passed: 0, error: null });
    const result = detail?.results[0];
    expect(result?.output).toBe('reply:prompt-judge');
    expect(result?.passed).toBe(false);
    expect(result?.judgeReason ?? '').toContain('评判出错');
    expect(result?.judgeReason ?? '').not.toContain(secret);
    expect(judgeCalls).toBe(1);
  });

  it('skips the llm judge without sending anything when the expert has an outbound policy', async () => {
    const { agentId, evalRunId } = await seed([
      {
        name: 'outbound-guarded',
        prompt: 'prompt-guarded',
        expectation: 'reply:prompt-guarded',
        judgeMode: 'llm',
      },
    ]);
    await addPolicy(agentId, 'outbound');

    await executeEvalRun({
      db,
      logger,
      redisUrl: 'redis://unused',
      evalRunId,
      judgeConfig: { knowledgeDir: tmpdir(), evalJudgeModel: 'judge-test' },
    });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(judgeCalls).toBe(0);
    expect(detail?.results[0]).toMatchObject({
      passed: false,
      output: 'reply:prompt-guarded',
      judgeReason: '该专家配置了出站内容策略，LLM 判分暂不可用，请改用 contains 判分',
    });
  });

  it('runs the llm judge when only inbound policies are enabled', async () => {
    const { agentId, evalRunId } = await seed([
      {
        name: 'inbound-only',
        prompt: 'prompt-inbound',
        expectation: 'reply:prompt-inbound',
        judgeMode: 'llm',
      },
    ]);
    await addPolicy(agentId, 'inbound');

    await executeEvalRun({
      db,
      logger,
      redisUrl: 'redis://unused',
      evalRunId,
      judgeConfig: { knowledgeDir: tmpdir(), evalJudgeModel: 'judge-test' },
    });

    expect(judgeCalls).toBe(1);
    expect((await repo.evalRepo.getRunDetail(db, evalRunId))?.results[0]?.judgeReason).toContain(
      '评判出错',
    );
  });

  it('grades with the inbound-redacted prompt instead of the raw snapshot', async () => {
    const secret = `sk-live-eval-inbound-${crypto.randomUUID()}`;
    const { agentId, evalRunId } = await seed([
      {
        name: 'inbound-redacted',
        prompt: `prompt-inbound ${secret}`,
        expectation: 'reply:prompt-inbound',
        judgeMode: 'llm',
      },
    ]);
    await addPolicy(agentId, 'inbound', 'redact', secret);

    await executeEvalRun({
      db,
      logger,
      redisUrl: 'redis://unused',
      evalRunId,
      judgeConfig: { knowledgeDir: tmpdir(), evalJudgeModel: 'judge-test' },
    });

    expect(judgeCalls).toBe(1);
    expect(judgePrompts[0]).toContain('任务输入：\nprompt-inbound [REDACTED]');
    expect(judgePrompts[0]).not.toContain(secret);
  });

  it('waits for a delegated child memory lock before admitting the eval case run', async () => {
    const { agentId, evalRunId } = await seed([
      { name: 'locked', prompt: 'prompt-locked', expectation: 'reply:prompt-locked' },
    ]);
    const childId = newId('agent');
    await db.insert(schema.agents).values({
      id: childId,
      slug: `eval-child-${crypto.randomUUID().slice(0, 8)}`,
      name: 'eval-child',
      model: 'test',
      parentId: agentId,
      createdBy: evalBusinessId,
      ownerBusinessId: evalBusinessId,
    });

    const client = await dbHandle.client.reserve();
    let settled = false;
    try {
      await client.unsafe('begin');
      await client.unsafe('select pg_advisory_xact_lock(hashtext($1))', [`agent:${childId}`]);
      const pending = executeEvalRun({ db, logger, redisUrl: 'redis://unused', evalRunId }).then(
        () => {
          settled = true;
        },
      );
      await Bun.sleep(200);
      expect(settled, 'eval admission did not wait for the child memory lock').toBe(false);
      await client.unsafe('commit');
      await pending;
    } finally {
      await client.unsafe('rollback').catch(() => undefined);
      client.release();
    }

    expect(mocks.queueAdd).toHaveBeenCalledTimes(1);
    expect((await repo.evalRepo.getRunDetail(db, evalRunId))?.evalRun.status).toBe('succeeded');
  });

  it('propagates a final finish failure and settles the batch without zeroing passed', async () => {
    const { evalRunId } = await seed([
      { name: 'alpha', prompt: 'prompt-alpha', expectation: 'reply:prompt-alpha' },
    ]);
    const functionName = 'eval_finish_fault';
    await dbHandle.client.unsafe(`
      create or replace function ${functionName}() returns trigger language plpgsql as $fn$
      begin
        if new.id = '${evalRunId}' and new.status = 'succeeded' then
          raise exception 'forced finish failure %', '${FINISH_SECRET}';
        end if;
        return new;
      end;
      $fn$
    `);
    await dbHandle.client.unsafe(`
      create trigger ${functionName}
      before update on eval_runs
      for each row execute function ${functionName}()
    `);
    try {
      let thrown: unknown;
      await expect(
        runEvalJob({ db, logger, redisUrl: 'redis://unused', job: { data: { evalRunId } } }).catch(
          (error: unknown) => {
            thrown = error;
            throw error;
          },
        ),
      ).rejects.toThrow('Failed query');
      expect(inspect(thrown, { depth: 8 })).toContain(FINISH_SECRET);
    } finally {
      await dbHandle.client.unsafe(`drop trigger if exists ${functionName} on eval_runs`);
      await dbHandle.client.unsafe(`drop function if exists ${functionName}()`);
    }

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({
      status: 'failed',
      passed: 1,
      error: EVAL_FAILURE_PUBLIC_MESSAGE,
    });
    expect(detail?.evalRun.error).not.toMatch(/Failed query|params:/);
    expect(detail?.evalRun.error).not.toContain(FINISH_SECRET);
    expect(detail?.evalRun.finishedAt).not.toBeNull();
    expect(logs.join('\n')).not.toContain(FINISH_SECRET);
    expect(detail?.results).toHaveLength(1);
  });

  it('skips an already claimed redelivery and keeps the persisted results', async () => {
    const { evalRunId, snapshot } = await seed([
      { name: 'alpha', prompt: 'prompt-alpha', expectation: 'reply:prompt-alpha' },
      { name: 'beta', prompt: 'prompt-beta', expectation: 'reply:prompt-beta' },
    ]);
    const [firstCase] = snapshot;
    if (!firstCase) throw new Error('expected first snapshot case');
    await repo.evalRepo.addResult(
      db,
      {
        id: newId('evalResult'),
        evalRunId,
        caseId: firstCase.id,
        caseSnapshot: firstCase,
        runId: null,
        passed: true,
        output: 'reply:prompt-alpha',
      },
      { recordProgress: true },
    );
    await db
      .update(schema.evalRuns)
      .set({ claimedAt: new Date() })
      .where(eq(schema.evalRuns.id, evalRunId));
    mocks.queueAdd.mockClear();

    await runEvalJob({ db, logger, redisUrl: 'redis://unused', job: { data: { evalRunId } } });

    expect(mocks.queueAdd).not.toHaveBeenCalled();
    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'running', passed: 1, error: null });
    expect(detail?.evalRun.finishedAt).toBeNull();
    expect(detail?.results).toHaveLength(1);
    expect(detail?.results[0]).toMatchObject({ passed: true, output: 'reply:prompt-alpha' });
  });

  it('settles a batch that never reached the processor from the failed event', async () => {
    const { evalRunId } = await seed([
      { name: 'alpha', prompt: 'prompt-alpha', expectation: 'reply:prompt-alpha' },
    ]);

    await handleEvalJobFailed({
      db,
      logger,
      job: { data: { evalRunId } },
      error: new UnrecoverableError('job stalled more than allowable limit'),
    });

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({
      status: 'failed',
      error: 'job stalled more than allowable limit',
    });
    expect(detail?.evalRun.finishedAt).not.toBeNull();
  });

  it('keeps the first terminal state and rejects late results', async () => {
    const { evalRunId, snapshot } = await seed([
      { name: 'alpha', prompt: 'prompt-alpha', expectation: 'reply:prompt-alpha' },
      { name: 'beta', prompt: 'prompt-beta', expectation: 'reply:prompt-beta' },
    ]);
    const [firstCase, secondCase] = snapshot;
    if (!firstCase || !secondCase) throw new Error('expected two snapshot cases');
    await repo.evalRepo.addResult(
      db,
      {
        id: newId('evalResult'),
        evalRunId,
        caseId: firstCase.id,
        caseSnapshot: firstCase,
        runId: null,
        passed: true,
        output: 'reply:prompt-alpha',
      },
      { recordProgress: true },
    );
    expect(await repo.evalRepo.cancelEvalRun(db, evalRunId)).toBe(true);

    await handleEvalJobFailed({
      db,
      logger,
      job: { data: { evalRunId } },
      error: new Error('late failure'),
    });
    await repo.evalRepo.addResult(
      db,
      {
        id: newId('evalResult'),
        evalRunId,
        caseId: secondCase.id,
        caseSnapshot: secondCase,
        runId: null,
        passed: true,
        output: 'reply:prompt-beta',
      },
      { recordProgress: true },
    );

    const detail = await repo.evalRepo.getRunDetail(db, evalRunId);
    expect(detail?.evalRun).toMatchObject({ status: 'cancelled', error: null, passed: 1 });
    expect(detail?.results).toHaveLength(1);
    expect(await repo.evalRepo.failEvalRun(db, evalRunId, 'late failure')).toBe(false);
    expect(await repo.evalRepo.cancelEvalRun(db, evalRunId)).toBe(false);
  });
});
