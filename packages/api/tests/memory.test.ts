import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentsContract } from '@agentport/contract/agents';
import { createServiceLogger } from '@agentport/core/logger';
import { type Database, newId, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { call } from '@orpc/server';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { RequestContext } from '../src/http/context.js';
import { writeMemoryTargetLocked } from '../src/modules/memory/changes.js';
import { memoryReviewsRouter } from '../src/modules/memory/router.js';
import * as enqueueMod from '../src/modules/runs/enqueue.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const dialect = new PgDialect();
const silentLogger = createServiceLogger({ service: 'api', env: 'test', version: '0.0.0', level: 'silent' });
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function captureError(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected promise to reject');
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeContext(db: Database, overrides: Partial<RequestContext> = {}): RequestContext {
  const principal: S.Principal = {
    kind: 'user',
    authUserId: 'usr_1',
    businessId: 'biz_1',
    username: 'tester',
    name: 'Tester',
    roles: [{ id: 'role_1', name: 'Tester', systemKey: null }],
    grants: [
      { permissionId: 'personal_memory.review', scope: 'own_data' },
      { permissionId: 'conversations.read', scope: 'own_data' },
    ],
  };
  return {
    db,
    client: {} as RequestContext['client'],
    config: {
      WORKSPACES_DIR: tmpdir(),
      KNOWLEDGE_DIR: tmpdir(),
      APP_SECRET_KEY,
      NODE_ENV: 'test',
      KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
    } as RequestContext['config'],
    log: silentLogger,
    auth: {} as RequestContext['auth'],
    authenticate: async () => undefined,
    principal,
    requestId: 'req_test_1',
    request: new Request('http://127.0.0.1/api/test'),
    responseHeaders: new Headers(),
    remoteAddress: '127.0.0.1',
    startedAt: 0,
    limit: async () => undefined,
    limitGlobal: async () => undefined,
    ...overrides,
  };
}

type AgentRow = typeof schema.agents.$inferSelect;

function makeAgentRow(id: string, slug: string): AgentRow {
  const now = new Date();
  return {
    id,
    slug,
    name: slug,
    model: 'claude-sonnet-4-5',
    createdBy: 'biz_1',
    ownerBusinessId: 'biz_1',
    role: '通用助手',
    description: '',
    systemPromptMd: '',
    allowedTools: [],
    disallowedTools: [],
    permissionMode: 'default',
    uiFormat: 'markdown',
    effort: null,
    enabled: true,
    visibility: 'private',
    tags: [],
    archivedAt: null,
    deletedAt: null,
    publishedAt: null,
    publishedVersion: null,
    maxTurns: 20,
    maxBudgetUsd: '2.0000',
    monthlyBudgetUsd: null,
    budgetAlertRatio: '0.800',
    timeoutMs: 600_000,
    isDefault: false,
    hooksEnabled: false,
    parentId: null,
    runtimeEnvironmentId: null,
    memoryPolicy: S.DEFAULT_MEMORY_POLICY,
    hooksConfig: {},
    createdAt: now,
    updatedAt: now,
  };
}

interface FakeMemoryDbState {
  agent: AgentRow;
  rules: Array<{
    id: string;
    agentId: string;
    slug: string;
    content: string;
    globs: string;
    createdAt: Date;
    updatedAt: Date;
  }>;
  memoryChanges: Array<Record<string, unknown>>;
}

function makeMemoryFakeDb(state: FakeMemoryDbState): Database {
  const selectChain = () => {
    let table: unknown = null;
    let whereSql: SQL | undefined;
    let cols: Record<string, unknown> | undefined;
    const run = async (): Promise<Array<Record<string, unknown>>> => {
      const q = whereSql ? dialect.sqlToQuery(whereSql) : { sql: '', params: [] as unknown[] };
      if (table === schema.agents) {
        if (q.params.includes(state.agent.id) && !q.sql.includes('"parent_id"')) {
          if (cols && 'v' in cols) {
            return [{ v: cols.v === schema.agents.slug ? state.agent.slug : state.agent.memoryPolicy }];
          }
          return [state.agent];
        }
        return [];
      }
      if (table === schema.runtimeEnvironments) {
        return [{ id: 'rte_1', name: 'default', versionId: null }];
      }
      if (table === schema.agentRules) {
        const slug = q.params.find((p): p is string => typeof p === 'string' && p !== state.agent.id);
        return state.rules.filter((r) => r.agentId === state.agent.id && (slug === undefined || r.slug === slug));
      }
      if (
        table === schema.agentRuns ||
        table === schema.memoryChanges ||
        table === schema.agentServers ||
        table === schema.agentSkills ||
        table === schema.agentPlugins ||
        table === schema.agentOutputStyles ||
        table === schema.agentHookFiles ||
        table === schema.agentWorkflows
      ) {
        return [];
      }
      if (table === schema.agentVersions) {
        return [{ v: 1 }];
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
    execute: async () => [],
    insert: (table: unknown) => ({
      values: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const rows: Array<Record<string, unknown>> = (Array.isArray(vals) ? vals : [vals]).map((row) => ({
          ...row,
          createdAt: row.createdAt ?? new Date(),
          updatedAt: row.updatedAt ?? new Date(),
        }));
        const execInsert = async () => {
          if (table === schema.memoryChanges) state.memoryChanges.push(...rows);
          if (table === schema.agentRules) {
            for (const r of rows) {
              const str = (v: unknown, fb = '') => (typeof v === 'string' ? v : fb);
              const slug = str(r.slug);
              const idx = state.rules.findIndex((x) => x.agentId === r.agentId && x.slug === slug);
              const next = {
                id: str(r.id, newId('rule')),
                agentId: str(r.agentId),
                slug,
                content: str(r.content),
                globs: str(r.globs),
                createdAt: new Date(),
                updatedAt: new Date(),
              };
              if (idx >= 0) state.rules[idx] = next;
              else state.rules.push(next);
            }
          }
          return rows;
        };
        const p = execInsert();
        return Object.assign(p, {
          onConflictDoUpdate: () => ({
            returning: () => p,
          }),
          onConflictDoNothing: () => ({
            returning: () => p,
          }),
          returning: () => p,
        });
      },
    }),
    update: (table: unknown) => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          const p = Promise.resolve(table === schema.agents ? [{ ...state.agent, ...vals }] : []);
          return Object.assign(p, { returning: () => p });
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (w: SQL | undefined) => {
        const q = w ? dialect.sqlToQuery(w) : { sql: '', params: [] as unknown[] };
        if (table === schema.agentRules) {
          const beforeLen = state.rules.length;
          state.rules = state.rules.filter((r) => !(q.params.includes(r.agentId) && q.params.includes(r.slug)));
          return Promise.resolve({ count: beforeLen - state.rules.length });
        }
        return Promise.resolve({ count: 0 });
      },
    }),
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };

  const db = dbObj as Database;
  return db;
}

describe('agents contract before baseline schema', () => {
  test('accepts before: null, before: string, and omitted before/body across write/delete memory & rule endpoints', () => {
    const parseIn = (proc: { '~orpc': { inputSchema?: { parse: (v: unknown) => unknown } } }, v: unknown) => {
      expect(proc['~orpc'].inputSchema).toBeDefined();
      return proc['~orpc'].inputSchema?.parse(v);
    };
    expect(
      parseIn(agentsContract.writeMemory, {
        params: { id: newId('agent'), name: 'MEMORY.md' },
        body: { content: 'next', before: null },
      }),
    ).toBeDefined();
    expect(
      parseIn(agentsContract.writeMemory, {
        params: { id: newId('agent'), name: 'topic.md' },
        body: { content: 'next', before: 'prev' },
      }),
    ).toBeDefined();
    expect(
      parseIn(agentsContract.writeMemory, {
        params: { id: newId('agent'), name: 'topic.md' },
        body: { content: 'next' },
      }),
    ).toBeDefined();

    expect(
      parseIn(agentsContract.deleteMemory, {
        params: { id: newId('agent'), name: 'topic.md' },
      }),
    ).toBeDefined();
    expect(
      parseIn(agentsContract.deleteMemory, {
        params: { id: newId('agent'), name: 'topic.md' },
        body: { before: 'prev' },
      }),
    ).toBeDefined();

    expect(
      parseIn(agentsContract.writeRule, {
        params: { id: newId('agent'), slug: 'my-rule' },
        body: { content: 'rule text', globs: '*.ts', before: null },
      }),
    ).toBeDefined();
    expect(
      parseIn(agentsContract.deleteRule, {
        params: { id: newId('agent'), slug: 'my-rule' },
      }),
    ).toBeDefined();
    expect(
      parseIn(agentsContract.deleteRule, {
        params: { id: newId('agent'), slug: 'my-rule' },
        body: { before: 'rule text' },
      }),
    ).toBeDefined();
  });
});

describe('writeMemoryTargetLocked optimistic locking', () => {
  test('enforces beforeContent baseline for agent_memory create, update, stale conflict, and delete', async () => {
    const workspacesDir = makeTempDir('agentport-mem-lock-');
    const agentId = newId('agent');
    const state: FakeMemoryDbState = {
      agent: makeAgentRow(agentId, 'mem-agent'),
      rules: [],
      memoryChanges: [],
    };
    const db = makeMemoryFakeDb(state);
    const target = { kind: 'agent_memory' as const, agentId, name: 'topic.md' };
    const topicPath = join(workspacesDir, 'mem-agent', 'agent-memory', 'topic.md');
    const indexPath = join(workspacesDir, 'mem-agent', 'agent-memory', 'MEMORY.md');

    mkdirSync(join(workspacesDir, 'mem-agent', 'agent-memory'), { recursive: true });
    writeFileSync(indexPath, '# Memory\n');

    await writeMemoryTargetLocked(db, {
      workspacesDir,
      businessId: 'biz_1',
      target,
      manualContent: 'v1',
      beforeContent: null,
    });
    expect(readFileSync(topicPath, 'utf8')).toBe('v1');
    expect(readFileSync(indexPath, 'utf8')).toContain('topic.md');

    expect(
      await captureError(
        writeMemoryTargetLocked(db, {
          workspacesDir,
          businessId: 'biz_1',
          target,
          manualContent: 'v2-race',
          beforeContent: null,
        }),
      ),
    ).toMatchObject({ code: 'CONFLICT_STALE', status: 409 });
    expect(readFileSync(topicPath, 'utf8')).toBe('v1');

    await writeMemoryTargetLocked(db, {
      workspacesDir,
      businessId: 'biz_1',
      target,
      manualContent: 'v2',
      beforeContent: 'v1',
    });
    expect(readFileSync(topicPath, 'utf8')).toBe('v2');

    expect(
      await captureError(
        writeMemoryTargetLocked(db, {
          workspacesDir,
          businessId: 'biz_1',
          target,
          manualContent: 'v3-stale',
          beforeContent: 'v1',
        }),
      ),
    ).toMatchObject({ code: 'CONFLICT_STALE', status: 409 });
    expect(readFileSync(topicPath, 'utf8')).toBe('v2');

    await writeMemoryTargetLocked(db, {
      workspacesDir,
      businessId: 'biz_1',
      target,
      manualContent: null,
      beforeContent: 'v2',
    });
    expect(existsSync(topicPath)).toBe(false);

    expect(
      await captureError(
        writeMemoryTargetLocked(db, {
          workspacesDir,
          businessId: 'biz_1',
          target,
          manualContent: null,
          beforeContent: 'v2',
        }),
      ),
    ).toMatchObject({ code: 'CONFLICT_STALE', status: 409 });
  });

  test('enforces beforeContent baseline for agent_rule create, update, stale conflict, and delete', async () => {
    const workspacesDir = makeTempDir('agentport-rule-lock-');
    const agentId = newId('agent');
    const state: FakeMemoryDbState = {
      agent: makeAgentRow(agentId, 'rule-agent'),
      rules: [],
      memoryChanges: [],
    };
    const db = makeMemoryFakeDb(state);
    const target = { kind: 'agent_rule' as const, agentId, slug: 'style' };

    await writeMemoryTargetLocked(db, {
      workspacesDir,
      businessId: 'biz_1',
      target,
      after: { content: 'rule-v1', globs: 'src/**/*.ts', index: null },
      beforeContent: null,
    });
    expect(state.rules[0]?.content).toBe('rule-v1');

    expect(
      await captureError(
        writeMemoryTargetLocked(db, {
          workspacesDir,
          businessId: 'biz_1',
          target,
          after: { content: 'rule-dup', globs: '', index: null },
          beforeContent: null,
        }),
      ),
    ).toMatchObject({ code: 'CONFLICT_STALE', status: 409 });

    await writeMemoryTargetLocked(db, {
      workspacesDir,
      businessId: 'biz_1',
      target,
      after: { content: 'rule-v2', globs: 'packages/**/*.ts', index: null },
      beforeContent: 'rule-v1',
    });
    expect(state.rules[0]?.content).toBe('rule-v2');

    expect(
      await captureError(
        writeMemoryTargetLocked(db, {
          workspacesDir,
          businessId: 'biz_1',
          target,
          after: { content: null, globs: '', index: null },
          beforeContent: 'rule-v1',
        }),
      ),
    ).toMatchObject({ code: 'CONFLICT_STALE', status: 409 });
    expect(state.rules).toHaveLength(1);
  });
});

describe('memoryReviews auth-before-budget ordering', () => {
  test('returns 404 before querying budget_limits when caller lacks agents.use access', async () => {
    const agentId = newId('agent');
    const convId = newId('conversation');
    let touchedBudget = false;
    const dbObj: object = {
      select: () => {
        let table: unknown = null;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === schema.budgetLimits) {
            touchedBudget = true;
            return [{ id: 'bgt_1', scopeKind: 'agent', scopeId: agentId, limitValue: '1', enabled: true }];
          }
          if (table === schema.memoryReviews) return [];
          if (table === schema.agents) {
            return [
              { id: agentId, ownerBusinessId: 'other_user', isDefault: false, deletedAt: null, archivedAt: null },
            ];
          }
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            leftJoin: () => chain,
            innerJoin: () => chain,
            where: () => chain,
            orderBy: () => chain,
            for: () => chain,
            limit: () => chain,
          },
        );
        return chain;
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(fakeDb),
    };
    const fakeDb = dbObj as Database;

    const ctx = makeContext(fakeDb);
    expect(
      await captureError(
        call(
          memoryReviewsRouter.create,
          {
            headers: { 'idempotency-key': 'idem_auth_first_1' },
            query: {},
            body: {
              modelAgentId: agentId,
              target: { kind: 'personal' },
              sources: [{ conversationId: convId }],
              instruction: '',
            },
          },
          { context: ctx },
        ),
      ),
    ).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(touchedBudget).toBe(false);
  });
});

describe('memoryReviews subagent parent-conversation source access', () => {
  type ConvRow = {
    id: string;
    agentId: string;
    createdBy: string;
    channelId: string | null;
    providerDestination: string | null;
  };
  type MsgRow = {
    id: string;
    conversationId: string;
    role: string;
    content: unknown;
    createdAt: Date;
  };

  function makeReviewCreateDb(state: {
    agents: AgentRow[];
    conversations: ConvRow[];
    messages: MsgRow[];
    rules: FakeMemoryDbState['rules'];
    createdReviews: Array<Record<string, unknown>>;
    createdRuns: Array<Record<string, unknown>>;
  }): Database {
    const selectChain = () => {
      let table: unknown = null;
      let whereSql: SQL | undefined;
      let cols: Record<string, unknown> | undefined;
      const run = async (): Promise<Array<Record<string, unknown>>> => {
        const q = whereSql ? dialect.sqlToQuery(whereSql) : { sql: '', params: [] as unknown[] };
        if (table === schema.agents) {
          const matched = state.agents.find((a) => q.params.includes(a.id));
          if (!matched) return [];
          if (cols && 'v' in cols) {
            if (cols.v === schema.agents.slug) return [{ v: matched.slug }];
            if (cols.v === schema.agents.memoryPolicy) return [{ v: matched.memoryPolicy }];
            if (cols.v === schema.agents.model) return [{ v: matched.model }];
            if (cols.v === schema.agents.monthlyBudgetUsd) return [{ v: matched.monthlyBudgetUsd }];
            return [{ v: null }];
          }
          return [matched];
        }
        if (table === schema.conversations) {
          return state.conversations.filter((c) => q.params.includes(c.id));
        }
        if (table === schema.messages) {
          return state.messages.filter((m) => q.params.includes(m.conversationId));
        }
        if (table === schema.agentRules) {
          return state.rules.filter(
            (r) => q.params.includes(r.agentId) && (q.params.includes(r.slug) || q.params.length <= 1),
          );
        }
        if (table === schema.departments) return [{ v: null }];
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
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = (Array.isArray(vals) ? vals : [vals]).map((r) => ({
            ...r,
            createdAt: r.createdAt ?? new Date(),
            updatedAt: r.updatedAt ?? new Date(),
          }));
          const exec = async () => {
            if (table === schema.agentRuns) state.createdRuns.push(...rows);
            if (table === schema.memoryReviews) state.createdReviews.push(...rows);
            return rows;
          };
          const p = exec();
          return Object.assign(p, {
            onConflictDoNothing: () => ({ returning: () => p }),
            returning: () => p,
          });
        },
      }),
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
    };
    const db = dbObj as Database;
    return db;
  }

  function makeReviewContext(db: Database, workspacesDir: string): RequestContext {
    return makeContext(db, {
      config: {
        WORKSPACES_DIR: workspacesDir,
        KNOWLEDGE_DIR: tmpdir(),
        APP_SECRET_KEY,
        NODE_ENV: 'test',
        KNOWLEDGE_PRIVATE_HOST_ALLOWLIST: '127.0.0.1',
      } as RequestContext['config'],
      principal: {
        kind: 'user',
        authUserId: 'usr_1',
        businessId: 'biz_1',
        username: 'tester',
        name: 'Tester',
        roles: [{ id: 'role_1', name: 'Tester', systemKey: null }],
        grants: [
          { permissionId: 'personal_memory.review', scope: 'own_data' },
          { permissionId: 'conversations.read', scope: 'own_data' },
          { permissionId: 'agents.use', scope: 'owned_agents' },
          { permissionId: 'agents.memory.read', scope: 'owned_agents' },
          { permissionId: 'agents.memory.write', scope: 'owned_agents' },
          { permissionId: 'agents.rules.read', scope: 'owned_agents' },
          { permissionId: 'agents.rules.write', scope: 'owned_agents' },
        ],
      },
    });
  }

  test('bound subagent creates agent_memory and agent_rule reviews from its parent conversation', async () => {
    const workspacesDir = makeTempDir('agentport-subagent-review-');
    const enqSpy = spyOn(enqueueMod, 'enqueueRunJob').mockResolvedValue(undefined);
    cleanups.push(() => enqSpy.mockRestore());

    const parent = makeAgentRow(newId('agent'), 'parent-expert');
    const child = { ...makeAgentRow(newId('agent'), 'child-subagent'), parentId: parent.id };
    mkdirSync(join(workspacesDir, child.slug, 'agent-memory'), { recursive: true });
    writeFileSync(join(workspacesDir, child.slug, 'agent-memory', 'MEMORY.md'), '# Memory\n');

    const parentConvId = newId('conversation');
    const msgId = newId('message');
    const state = {
      agents: [parent, child],
      conversations: [
        { id: parentConvId, agentId: parent.id, createdBy: 'biz_1', channelId: null, providerDestination: null },
      ],
      messages: [
        {
          id: msgId,
          conversationId: parentConvId,
          role: 'user',
          content: [{ type: 'text', text: '记住以后统一使用中文回复' }],
          createdAt: new Date(),
        },
      ],
      rules: [],
      createdReviews: [] as Array<Record<string, unknown>>,
      createdRuns: [] as Array<Record<string, unknown>>,
    };
    const ctx = makeReviewContext(makeReviewCreateDb(state), workspacesDir);

    const memRes = await call(
      memoryReviewsRouter.create,
      {
        headers: { 'idempotency-key': 'idem_sub_mem_1' },
        query: {},
        body: {
          modelAgentId: child.id,
          target: { kind: 'agent_memory', agentId: child.id, name: 'style.md' },
          sources: [{ conversationId: parentConvId }],
          instruction: '',
        },
      },
      { context: ctx },
    );
    expect(memRes.runId).toBeTruthy();

    const ruleRes = await call(
      memoryReviewsRouter.create,
      {
        headers: { 'idempotency-key': 'idem_sub_rule_1' },
        query: {},
        body: {
          modelAgentId: child.id,
          target: { kind: 'agent_rule', agentId: child.id, slug: 'reply-lang' },
          sources: [{ conversationId: parentConvId }],
          instruction: '',
        },
      },
      { context: ctx },
    );
    expect(ruleRes.runId).toBeTruthy();
    expect(state.createdReviews).toHaveLength(2);
    expect(state.createdReviews[0]).toMatchObject({
      target: { kind: 'agent_memory', agentId: child.id, name: 'style.md' },
      sources: [{ conversationId: parentConvId, fromMessageId: msgId, throughMessageId: msgId }],
    });
    expect(state.createdReviews[1]).toMatchObject({
      target: { kind: 'agent_rule', agentId: child.id, slug: 'reply-lang' },
      sources: [{ conversationId: parentConvId, fromMessageId: msgId, throughMessageId: msgId }],
    });
    expect(enqSpy).toHaveBeenCalledTimes(2);
  });

  test('rejects conversation from an unrelated agent with INVALID_INPUT', async () => {
    const workspacesDir = makeTempDir('agentport-subagent-unrelated-');
    const enqSpy = spyOn(enqueueMod, 'enqueueRunJob').mockResolvedValue(undefined);
    cleanups.push(() => enqSpy.mockRestore());

    const parent = makeAgentRow(newId('agent'), 'parent-expert');
    const child = { ...makeAgentRow(newId('agent'), 'child-subagent'), parentId: parent.id };
    const unrelated = makeAgentRow(newId('agent'), 'unrelated-expert');
    const unrelatedConvId = newId('conversation');
    const db = makeReviewCreateDb({
      agents: [parent, child, unrelated],
      conversations: [
        { id: unrelatedConvId, agentId: unrelated.id, createdBy: 'biz_1', channelId: null, providerDestination: null },
      ],
      messages: [
        {
          id: newId('message'),
          conversationId: unrelatedConvId,
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
          createdAt: new Date(),
        },
      ],
      rules: [],
      createdReviews: [],
      createdRuns: [],
    });
    const ctx = makeReviewContext(db, workspacesDir);

    expect(
      await captureError(
        call(
          memoryReviewsRouter.create,
          {
            headers: { 'idempotency-key': 'idem_sub_unrelated_1' },
            query: {},
            body: {
              modelAgentId: child.id,
              target: { kind: 'agent_rule', agentId: child.id, slug: 'reply-lang' },
              sources: [{ conversationId: unrelatedConvId }],
              instruction: '',
            },
          },
          { context: ctx },
        ),
      ),
    ).toMatchObject({ code: 'INVALID_INPUT', status: 400 });
    expect(enqSpy).not.toHaveBeenCalled();
  });

  test('rejects parent agent trying to pull from a child subagent conversation with INVALID_INPUT', async () => {
    const workspacesDir = makeTempDir('agentport-parent-from-child-');
    const enqSpy = spyOn(enqueueMod, 'enqueueRunJob').mockResolvedValue(undefined);
    cleanups.push(() => enqSpy.mockRestore());

    const parent = makeAgentRow(newId('agent'), 'parent-expert');
    const child = { ...makeAgentRow(newId('agent'), 'child-subagent'), parentId: parent.id };
    const childConvId = newId('conversation');
    const db = makeReviewCreateDb({
      agents: [parent, child],
      conversations: [
        { id: childConvId, agentId: child.id, createdBy: 'biz_1', channelId: null, providerDestination: null },
      ],
      messages: [
        {
          id: newId('message'),
          conversationId: childConvId,
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
          createdAt: new Date(),
        },
      ],
      rules: [],
      createdReviews: [],
      createdRuns: [],
    });
    const ctx = makeReviewContext(db, workspacesDir);

    expect(
      await captureError(
        call(
          memoryReviewsRouter.create,
          {
            headers: { 'idempotency-key': 'idem_parent_from_child_1' },
            query: {},
            body: {
              modelAgentId: parent.id,
              target: { kind: 'agent_rule', agentId: parent.id, slug: 'reply-lang' },
              sources: [{ conversationId: childConvId }],
              instruction: '',
            },
          },
          { context: ctx },
        ),
      ),
    ).toMatchObject({ code: 'INVALID_INPUT', status: 400 });
    expect(enqSpy).not.toHaveBeenCalled();
  });

  test('rejects sibling subagent trying to pull from another subagent conversation under the same parent', async () => {
    const workspacesDir = makeTempDir('agentport-sibling-subagent-');
    const enqSpy = spyOn(enqueueMod, 'enqueueRunJob').mockResolvedValue(undefined);
    cleanups.push(() => enqSpy.mockRestore());

    const parent = makeAgentRow(newId('agent'), 'parent-expert');
    const subA = { ...makeAgentRow(newId('agent'), 'sub-a'), parentId: parent.id };
    const subB = { ...makeAgentRow(newId('agent'), 'sub-b'), parentId: parent.id };
    const subBConvId = newId('conversation');
    const db = makeReviewCreateDb({
      agents: [parent, subA, subB],
      conversations: [
        { id: subBConvId, agentId: subB.id, createdBy: 'biz_1', channelId: null, providerDestination: null },
      ],
      messages: [
        {
          id: newId('message'),
          conversationId: subBConvId,
          role: 'user',
          content: [{ type: 'text', text: 'hello' }],
          createdAt: new Date(),
        },
      ],
      rules: [],
      createdReviews: [],
      createdRuns: [],
    });
    const ctx = makeReviewContext(db, workspacesDir);

    expect(
      await captureError(
        call(
          memoryReviewsRouter.create,
          {
            headers: { 'idempotency-key': 'idem_sibling_subagent_1' },
            query: {},
            body: {
              modelAgentId: subA.id,
              target: { kind: 'agent_rule', agentId: subA.id, slug: 'reply-lang' },
              sources: [{ conversationId: subBConvId }],
              instruction: '',
            },
          },
          { context: ctx },
        ),
      ),
    ).toMatchObject({ code: 'INVALID_INPUT', status: 400 });
    expect(enqSpy).not.toHaveBeenCalled();
  });
});
