import { afterEach, describe, expect, test } from 'bun:test';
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
