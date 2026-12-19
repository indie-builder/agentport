import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';

import type { Logger } from '@agentport/core/logger';
import { type Database, newId, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import type { SDKMessage, SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk';
import type { RedisClient } from 'bun';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { Config } from '../src/config.js';
import { executeMemoryReview } from '../src/memory/memory-review.js';
import type { OneShotQueryFn } from '../src/one-shot-sdk.js';
import { closeRunnerClient, configureRunnerClient } from '../src/runner-client.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const dialect = new PgDialect();
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeLogger(): Logger {
  const noop = () => undefined;
  const logger = {
    level: 'silent',
    info: noop,
    debug: noop,
    trace: noop,
    error: noop,
    fatal: noop,
    warn: noop,
    child: () => logger,
  };
  return logger as unknown as Logger;
}

function makeTestConfig(): Config {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: 'postgres://agentport:agentport@127.0.0.1:5432/agentport',
    DB_POOL_MAX: 2,
    WORKSPACES_DIR: tmpdir(),
    SANDBOX_IMAGE: 'agentport/sandbox:dev',
    SANDBOX_EGRESS: 'open',
    SANDBOX_MEMORY: '1g',
    SANDBOX_CPUS: 1,
    SANDBOX_PIDS: 128,
    SANDBOX_IDLE_TIMEOUT_MS: 90_000,
    SANDBOX_WARM_RUNNER_TTL_MS: 15_000,
    SANDBOX_MAX_WARM_SHELLS: 2,
    SANDBOX_MAX_ACTIVE: 2,
    AGENT_MAX_CONCURRENT: 1,
    ONE_SHOT_MAX_CONCURRENT: 1,
    DOCLING_MAX_CONCURRENT: 1,
    DOCLING_SCALE_TO_ZERO: false,
    DOCLING_CONTAINER_NAME: 'agentport-docling-1',
    DOCLING_IDLE_STOP_MS: 60_000,
    RETAIN_RUN_DAYS: 30,
    RETAIN_MESSAGE_DAYS: 90,
    RETAIN_AGENT_VERSIONS: 10,
    AGENT_TIMEOUT_MS: 60_000,
    SCHEDULE_RECONCILE_MS: 300_000,
    SANDBOX_MAX_FIELD_BYTES: S.DEFAULT_SANDBOX_MAX_FIELD_BYTES,
    SANDBOX_API_URL: 'http://127.0.0.1:3000',
    APP_SECRET_KEY,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
    ANTHROPIC_API_KEY: 'sk-env-fallback',
    MODEL_PROXY_PORT: 0,
    MODEL_PROVIDER_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
    WREN_RUNTIME_URL: 'http://127.0.0.1:5010',
    WREN_SCALE_TO_ZERO: false,
    WREN_CONTAINER_NAME: 'agentport-wren-runtime-1',
    WREN_IDLE_STOP_MS: 120_000,
    KNOWLEDGE_DIR: tmpdir(),
    KNOWLEDGE_SUMMARY_MODEL: undefined,
    EVAL_JUDGE_MODEL: undefined,
    DATA_DOMAIN_ENRICH_MODEL: undefined,
    KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '',
    WEBHOOK_PRIVATE_HOST_ALLOWLIST: '',
  };
}

function setupFakeRunnerRedis(logger: Logger): void {
  const fakeRedis = {
    onclose: null,
    onconnect: null,
    async subscribe() {
      return 1;
    },
    async unsubscribe() {},
    async exists() {
      return 0;
    },
    async publish() {
      return 0;
    },
    async send() {
      return 0;
    },
    close() {},
  };
  configureRunnerClient('redis://127.0.0.1:6379', logger, () => fakeRedis as unknown as RedisClient);
  cleanups.push(async () => {
    await closeRunnerClient();
  });
}

type ContentPolicyRow = typeof schema.contentPolicies.$inferSelect;

interface FakeReviewDbState {
  run: {
    id: string;
    trigger: 'review';
    agentId: string;
    conversationId: string;
    model: string;
    agentVersion: number | null;
    definitionSnapshot: null;
  };
  agent: {
    id: string;
    model: string;
    maxTurns: number;
    maxBudgetUsd: string;
    timeoutMs: number;
  };
  review: {
    runId: string;
    businessId: string;
    modelAgentId: string;
    requestKey: string;
    requestHash: string;
    target: S.MemoryReviewTarget;
    sources: S.MemoryReviewSource[];
    instruction: string;
    before: S.MemoryContentSnapshot;
    proposal: S.MemoryReviewProposal | null;
    decision: 'pending' | 'applied' | 'rejected';
    appliedChangeId: string | null;
    createdAt: Date;
  };
  conversations: Array<{ id: string; agentId: string; channelId: string | null; providerDestination: string | null }>;
  messages: Array<{ id: string; conversationId: string; role: string; content: unknown; createdAt: Date }>;
  contentPolicies: ContentPolicyRow[];
  terminalUpdate: { status: string; error: string | null } | null;
  savedProposal: S.MemoryReviewProposal | null;
}

function makePolicy(agentId: string, pattern: string, action: 'redact' | 'block'): ContentPolicyRow {
  const now = new Date();
  return {
    id: newId('contentPolicy'),
    name: `policy-${pattern}`,
    description: '',
    direction: 'outbound',
    action,
    matchType: 'keyword',
    caseSensitive: false,
    pattern,
    agentId,
    priority: 100,
    enabled: true,
    version: 1,
    createdBy: 'biz_1',
    createdAt: now,
    updatedAt: now,
  };
}

function makeReviewDb(state: FakeReviewDbState): Database {
  const selectChain = () => {
    let table: unknown = null;
    let whereSql: SQL | undefined;
    let cols: Record<string, unknown> | undefined;
    const run = async (): Promise<Array<Record<string, unknown>>> => {
      const q = whereSql ? dialect.sqlToQuery(whereSql) : { sql: '', params: [] as unknown[] };
      if (table === schema.agentRuns) {
        if (cols && 'v' in cols) return [{ v: state.run.conversationId }];
        return [state.run];
      }
      if (table === schema.agents) return [state.agent];
      if (table === schema.memoryReviews) return [state.review];
      if (table === schema.conversations) {
        const conv = state.conversations.find((c) => q.params.includes(c.id));
        if (!conv) return [];
        if (cols && 'v' in cols) return [{ v: conv.providerDestination }];
        return [conv];
      }
      if (table === schema.messages) {
        return state.messages.filter((m) => q.params.includes(m.conversationId));
      }
      if (table === schema.contentPolicies) {
        return state.contentPolicies.filter((p) => p.enabled && (p.agentId === null || q.params.includes(p.agentId)));
      }
      return [];
    };
    const chain = Object.assign(
      Promise.resolve().then(() => run()),
      {
        from: (t: unknown) => ((table = t), chain),
        leftJoin: () => chain,
        innerJoin: () => chain,
        where: (w: SQL | undefined) => ((whereSql = w), chain),
        orderBy: () => chain,
        for: () => chain,
        limit: () => chain,
      },
    );
    return {
      select: (c?: Record<string, unknown>) => {
        cols = c;
        return chain;
      },
    };
  };

  const dbObj: object = {
    select: (c?: Record<string, unknown>) => selectChain().select(c),
    selectDistinct: (c?: Record<string, unknown>) => selectChain().select(c),
    execute: async () => [],
    insert: () => ({
      values: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const rows = (Array.isArray(vals) ? vals : [vals]).map((r) => ({ id: newId('policyEvent'), ...r }));
        const p = Promise.resolve(rows);
        return Object.assign(p, {
          onConflictDoNothing: () => ({ returning: () => p }),
          returning: () => p,
        });
      },
    }),
    update: (table: unknown) => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          const exec = async () => {
            if (table === schema.agentRuns && typeof vals.status === 'string') {
              state.terminalUpdate = {
                status: vals.status,
                error: typeof vals.error === 'string' ? vals.error : null,
              };
              return [
                {
                  id: state.run.id,
                  channelId: null,
                  agentId: state.run.agentId,
                  conversationId: state.run.conversationId,
                  initiatedBy: null,
                  departmentId: null,
                  scheduleId: null,
                  trigger: 'review',
                  costUsd: null,
                  metadata: null,
                },
              ];
            }
            if (table === schema.memoryReviews) {
              state.savedProposal = (vals.proposal as S.MemoryReviewProposal | null) ?? null;
              return [{ id: state.review.runId }];
            }
            return [];
          };
          const p = exec();
          return Object.assign(p, { returning: () => p });
        },
      }),
    }),
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };
  const db = dbObj as Database;
  return db;
}

function makeProposalQueryFn(proposal: S.MemoryReviewProposal, capturedPrompts: string[]): OneShotQueryFn {
  return ({ prompt }) => {
    capturedPrompts.push(prompt);
    async function* stream(): AsyncGenerator<SDKMessage, void> {
      const msg: SDKResultSuccess = {
        type: 'result',
        subtype: 'success',
        duration_ms: 1,
        duration_api_ms: 1,
        is_error: false,
        num_turns: 1,
        result: 'ok',
        stop_reason: null,
        total_cost_usd: 0,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
          fallback_credit: null,
          inference_geo: 'not_available',
          iterations: [],
          output_tokens_details: { thinking_tokens: 0 },
          server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
          service_tier: 'standard',
          speed: 'standard',
        },
        modelUsage: {},
        permission_denials: [],
        structured_output: proposal,
        uuid: '00000000-0000-0000-0000-000000000001',
        session_id: 's_mem_review_1',
      };
      yield msg;
    }
    return stream();
  };
}

function makeReviewState(opts: {
  runAgentId: string;
  targetAgentId: string;
  convAgentId: string;
  msgText: string;
  target?: S.MemoryReviewTarget;
  before?: S.MemoryContentSnapshot;
  contentPolicies?: ContentPolicyRow[];
}): FakeReviewDbState {
  const runId = newId('run');
  const convId = newId('conversation');
  const msgId = newId('message');
  return {
    run: {
      id: runId,
      trigger: 'review',
      agentId: opts.runAgentId,
      conversationId: convId,
      model: 'claude-sonnet-4-5',
      agentVersion: null,
      definitionSnapshot: null,
    },
    agent: {
      id: opts.runAgentId,
      model: 'claude-sonnet-4-5',
      maxTurns: 5,
      maxBudgetUsd: '1.0000',
      timeoutMs: 30_000,
    },
    review: {
      runId,
      businessId: 'biz_1',
      modelAgentId: opts.runAgentId,
      requestKey: `req_${runId}`,
      requestHash: 'hash_1',
      target: opts.target ?? { kind: 'agent_rule', agentId: opts.targetAgentId, slug: 'style' },
      sources: [{ conversationId: convId, fromMessageId: msgId, throughMessageId: msgId }],
      instruction: '',
      before: opts.before ?? { content: null, globs: '', index: null },
      proposal: null,
      decision: 'pending',
      appliedChangeId: null,
      createdAt: new Date(),
    },
    conversations: [{ id: convId, agentId: opts.convAgentId, channelId: null, providerDestination: null }],
    messages: [
      {
        id: msgId,
        conversationId: convId,
        role: 'user',
        content: [{ type: 'text', text: opts.msgText }],
        createdAt: new Date(),
      },
    ],
    contentPolicies: opts.contentPolicies ?? [],
    terminalUpdate: null,
    savedProposal: null,
  };
}

describe('executeMemoryReview parent-conversation support & outbound policy scope', () => {
  test('includes parent-conversation scoping instruction when source conversation belongs to parent agent', async () => {
    const logger = makeLogger();
    setupFakeRunnerRedis(logger);
    const parentId = newId('agent');
    const subagentId = newId('agent');
    const state = makeReviewState({
      runAgentId: subagentId,
      targetAgentId: subagentId,
      convAgentId: parentId,
      msgText: '子智能体报告统一使用表格',
    });
    const msgId = state.messages[0]!.id;
    const prompts: string[] = [];

    await executeMemoryReview(
      makeReviewDb(state),
      { runId: state.run.id, redisUrl: 'redis://127.0.0.1:6379', signal: new AbortController().signal },
      {
        config: makeTestConfig(),
        logger,
        queryFn: makeProposalQueryFn(
          {
            proposedContent: '报告统一使用表格',
            summary: '整理表格规范',
            evidence: [{ messageId: msgId, kind: 'user_fact', quote: '子智能体报告统一使用表格' }],
          },
          prompts,
        ),
      },
    );

    expect(state.terminalUpdate).toEqual({ status: 'succeeded', error: null });
    expect(state.savedProposal?.proposedContent).toBe('报告统一使用表格');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('来源会话来自父专家与该子智能体的协作过程');
  });

  test('omits parent-conversation scoping instruction when source conversation belongs to the target agent itself', async () => {
    const logger = makeLogger();
    setupFakeRunnerRedis(logger);
    const agentId = newId('agent');
    const state = makeReviewState({
      runAgentId: agentId,
      targetAgentId: agentId,
      convAgentId: agentId,
      msgText: '输出保持精简',
    });
    const msgId = state.messages[0]!.id;
    const prompts: string[] = [];

    await executeMemoryReview(
      makeReviewDb(state),
      { runId: state.run.id, redisUrl: 'redis://127.0.0.1:6379', signal: new AbortController().signal },
      {
        config: makeTestConfig(),
        logger,
        queryFn: makeProposalQueryFn(
          {
            proposedContent: '输出保持精简',
            summary: '记录输出要求',
            evidence: [{ messageId: msgId, kind: 'user_fact', quote: '输出保持精简' }],
          },
          prompts,
        ),
      },
    );

    expect(state.terminalUpdate).toEqual({ status: 'succeeded', error: null });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain('来源会话来自父专家与该子智能体的协作过程');
  });

  test('enforces outbound content policies for target subagent, source parent agent, and run modelAgentId', async () => {
    const logger = makeLogger();
    setupFakeRunnerRedis(logger);
    const runAgentId = newId('agent');
    const targetSubagentId = newId('agent');
    const sourceParentId = newId('agent');

    const redactState = makeReviewState({
      runAgentId,
      targetAgentId: targetSubagentId,
      convAgentId: sourceParentId,
      msgText: 'TOKEN_RUN TOKEN_TARGET TOKEN_PARENT',
      contentPolicies: [
        makePolicy(runAgentId, 'TOKEN_RUN', 'redact'),
        makePolicy(targetSubagentId, 'TOKEN_TARGET', 'redact'),
        makePolicy(sourceParentId, 'TOKEN_PARENT', 'redact'),
      ],
    });
    const prompts: string[] = [];
    await executeMemoryReview(
      makeReviewDb(redactState),
      { runId: redactState.run.id, redisUrl: 'redis://127.0.0.1:6379', signal: new AbortController().signal },
      {
        config: makeTestConfig(),
        logger,
        queryFn: makeProposalQueryFn({ proposedContent: null, summary: '无长期内容', evidence: [] }, prompts),
      },
    );

    expect(redactState.terminalUpdate).toEqual({ status: 'succeeded', error: null });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain('TOKEN_RUN');
    expect(prompts[0]).not.toContain('TOKEN_TARGET');
    expect(prompts[0]).not.toContain('TOKEN_PARENT');

    const blockState = makeReviewState({
      runAgentId,
      targetAgentId: targetSubagentId,
      convAgentId: sourceParentId,
      msgText: 'FORBIDDEN_SUBAGENT_SECRET',
      contentPolicies: [makePolicy(targetSubagentId, 'FORBIDDEN_SUBAGENT_SECRET', 'block')],
    });
    const blockedPrompts: string[] = [];
    await executeMemoryReview(
      makeReviewDb(blockState),
      { runId: blockState.run.id, redisUrl: 'redis://127.0.0.1:6379', signal: new AbortController().signal },
      {
        config: makeTestConfig(),
        logger,
        queryFn: makeProposalQueryFn({ proposedContent: null, summary: 'unused', evidence: [] }, blockedPrompts),
      },
    );

    expect(blockState.terminalUpdate).toEqual({
      status: 'failed',
      error: '记忆审核提示词被出站内容策略拦截',
    });
    expect(blockedPrompts).toHaveLength(0);
  });

  test('uses rule 12 for agent_memory target when source conversation belongs to parent agent', async () => {
    const logger = makeLogger();
    setupFakeRunnerRedis(logger);
    const parentId = newId('agent');
    const subagentId = newId('agent');
    const state = makeReviewState({
      runAgentId: subagentId,
      targetAgentId: subagentId,
      convAgentId: parentId,
      msgText: '子智能体记忆用项目列表整理',
      target: { kind: 'agent_memory', agentId: subagentId, name: 'style.md' },
      before: { content: null, globs: null, index: { content: '# Memory\n' } },
    });
    const msgId = state.messages[0]!.id;
    const prompts: string[] = [];

    await executeMemoryReview(
      makeReviewDb(state),
      { runId: state.run.id, redisUrl: 'redis://127.0.0.1:6379', signal: new AbortController().signal },
      {
        config: makeTestConfig(),
        logger,
        queryFn: makeProposalQueryFn(
          {
            proposedContent: '- 使用项目列表整理',
            summary: '整理记忆格式',
            evidence: [{ messageId: msgId, kind: 'user_fact', quote: '子智能体记忆用项目列表整理' }],
          },
          prompts,
        ),
      },
    );

    expect(state.terminalUpdate).toEqual({ status: 'succeeded', error: null });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('\n12. 来源会话来自父专家与该子智能体的协作过程：');
  });

  test('handles personal target with null targetAgentId and checks only run.agentId plus source agentId policies', async () => {
    const logger = makeLogger();
    setupFakeRunnerRedis(logger);
    const runAgentId = newId('agent');
    const convAgentId = newId('agent');
    const state = makeReviewState({
      runAgentId,
      targetAgentId: runAgentId,
      convAgentId,
      msgText: '偏好 TOKEN_RUN 和 TOKEN_CONV 简短回复',
      target: { kind: 'personal' },
      before: { content: null, globs: null, index: null },
      contentPolicies: [makePolicy(runAgentId, 'TOKEN_RUN', 'redact'), makePolicy(convAgentId, 'TOKEN_CONV', 'redact')],
    });
    const msgId = state.messages[0]!.id;
    const prompts: string[] = [];

    await executeMemoryReview(
      makeReviewDb(state),
      { runId: state.run.id, redisUrl: 'redis://127.0.0.1:6379', signal: new AbortController().signal },
      {
        config: makeTestConfig(),
        logger,
        queryFn: makeProposalQueryFn(
          {
            proposedContent: '喜欢简短回复',
            summary: '记录个人偏好',
            evidence: [{ messageId: msgId, kind: 'user_fact', quote: '偏好 TOKEN_RUN 和 TOKEN_CONV 简短回复' }],
          },
          prompts,
        ),
      },
    );

    expect(state.terminalUpdate).toEqual({ status: 'succeeded', error: null });
    expect(state.savedProposal?.proposedContent).toBe('喜欢简短回复');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('审核目标：个人记忆');
    expect(prompts[0]).not.toContain('TOKEN_RUN');
    expect(prompts[0]).not.toContain('TOKEN_CONV');
    expect(prompts[0]).not.toContain('来源会话来自父专家与该子智能体的协作过程');
  });

  test('fails closed when published agentVersion is missing instead of falling back to live agent row', async () => {
    const logger = makeLogger();
    setupFakeRunnerRedis(logger);
    const agentId = newId('agent');
    const state = makeReviewState({
      runAgentId: agentId,
      targetAgentId: agentId,
      convAgentId: agentId,
      msgText: '记住规则',
      target: { kind: 'agent_rule', agentId, slug: 'rules' },
      before: { content: null, globs: null, index: null },
    });
    state.run.agentVersion = 4;
    const prompts: string[] = [];

    await executeMemoryReview(
      makeReviewDb(state),
      { runId: state.run.id, redisUrl: 'redis://127.0.0.1:6379', signal: new AbortController().signal },
      {
        config: makeTestConfig(),
        logger,
        queryFn: makeProposalQueryFn({ proposedContent: null, summary: 'unused', evidence: [] }, prompts),
      },
    );

    expect(prompts).toHaveLength(0);
    expect(state.terminalUpdate?.status).toBe('failed');
    expect(state.terminalUpdate?.error).toContain(`agent ${agentId} version 4 not found`);
  });
});
