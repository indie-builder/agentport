import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentsContract } from '@agentport/contract/agents';
import * as C from '@agentport/core';
import type { Logger } from '@agentport/core/logger';
import { type Database, newId, schema } from '@agentport/db';
import * as S from '@agentport/shared';
import { call } from '@orpc/server';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { RequestContext } from '../src/http/context.js';
import { jobHandlers, modelProfileHandlers } from '../src/modules/knowledge/bases.js';
import { ingestNewDocument, storeBlob, withTrackedCleanup } from '../src/modules/knowledge/common.js';
import { baseFaqHandlers } from '../src/modules/knowledge/faq.js';
import { documentManualHandlers } from '../src/modules/knowledge/manual-batch.js';
import { baseSourceHandlers, sourceHandlers } from '../src/modules/knowledge/sources.js';
import { wikiHandlers } from '../src/modules/knowledge/wiki.js';
import { writeMemoryTargetLocked } from '../src/modules/memory/changes.js';
import { memoryReviewsRouter } from '../src/modules/memory/router.js';

const APP_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const dialect = new PgDialect();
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

function makeContext(db: Database, overrides: Partial<RequestContext> = {}): RequestContext {
  const principal: S.Principal = {
    kind: 'user',
    authUserId: 'usr_1',
    businessId: 'biz_1',
    username: 'tester',
    name: 'Tester',
    roles: [{ id: 'role_1', name: 'Tester', systemKey: null }],
    grants: [
      { permissionId: 'knowledge.read', scope: 'platform' },
      { permissionId: 'knowledge.content.manage', scope: 'platform' },
      { permissionId: 'knowledge.publish', scope: 'platform' },
      { permissionId: 'knowledge.sources.manage', scope: 'platform' },
      { permissionId: 'knowledge.models.manage', scope: 'platform' },
      { permissionId: 'knowledge.execute', scope: 'platform' },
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
    log: makeLogger(),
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

  const makeExec = (): Record<string, unknown> => ({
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
  });

  const db = makeExec() as unknown as Database;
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

describe('knowledge disk blob rollback cleanup & quota lock', () => {
  test('withTrackedCleanup removes per-ID private directories on tx failure while never unlinking shared content-addressed blobs', async () => {
    const knowledgeDir = makeTempDir('agentport-kb-blobs-');
    const existingBytes = Buffer.from('shared-existing-content', 'utf8');
    const newBytes = Buffer.from('brand-new-content', 'utf8');

    const sharedSha = await storeBlob(knowledgeDir, existingBytes);
    const sharedPath = C.knowledgeBlobPath(knowledgeDir, sharedSha);
    expect(existsSync(sharedPath)).toBe(true);

    const existingDocId = newId('knowledgeDocument');
    const oldVerId = newId('knowledgeVersion');
    const newVerId = newId('knowledgeVersion');
    const existingVerDir = C.knowledgeVersionDir(knowledgeDir, existingDocId, oldVerId);
    const newVerDir = C.knowledgeVersionDir(knowledgeDir, existingDocId, newVerId);
    mkdirSync(existingVerDir, { recursive: true });
    writeFileSync(C.knowledgeVersionMarkdownPath(knowledgeDir, existingDocId, oldVerId), '# Existing');

    const newDocId = newId('knowledgeDocument');
    const newDocDir = C.knowledgeDocumentDir(knowledgeDir, newDocId);
    const newDocVerId = newId('knowledgeVersion');

    const newBlobPath = C.knowledgeBlobPath(knowledgeDir, C.sha256Hex(newBytes));
    expect(
      await captureError(
        withTrackedCleanup(async (track) => {
          const dupSha = await storeBlob(knowledgeDir, existingBytes);
          expect(dupSha).toBe(sharedSha);

          const freshSha = await storeBlob(knowledgeDir, newBytes);
          expect(freshSha).toBe(C.sha256Hex(newBytes));
          expect(existsSync(newBlobPath)).toBe(true);

          track(newDocDir);
          mkdirSync(C.knowledgeVersionDir(knowledgeDir, newDocId, newDocVerId), { recursive: true });
          writeFileSync(C.knowledgeVersionMarkdownPath(knowledgeDir, newDocId, newDocVerId), '# New Doc');

          track(newVerDir);
          mkdirSync(newVerDir, { recursive: true });
          writeFileSync(C.knowledgeVersionMarkdownPath(knowledgeDir, existingDocId, newVerId), '# Draft');

          C.fail('BUDGET_EXCEEDED', '知识库文档配额已用尽（已用 10 / 上限 10）');
        }),
      ),
    ).toMatchObject({ code: 'BUDGET_EXCEEDED', status: 409 });

    expect(existsSync(newDocDir)).toBe(false);
    expect(existsSync(newVerDir)).toBe(false);
    expect(existsSync(existingVerDir)).toBe(true);
    expect(existsSync(newBlobPath)).toBe(true);
    expect(readFileSync(newBlobPath, 'utf8')).toBe('brand-new-content');
    expect(existsSync(sharedPath)).toBe(true);
    expect(readFileSync(sharedPath, 'utf8')).toBe('shared-existing-content');

    const committedDocId = newId('knowledgeDocument');
    const committedDir = C.knowledgeDocumentDir(knowledgeDir, committedDocId);
    const committedVerId = newId('knowledgeVersion');
    await withTrackedCleanup(async (track) => {
      track(committedDir);
      mkdirSync(C.knowledgeVersionDir(knowledgeDir, committedDocId, committedVerId), { recursive: true });
      writeFileSync(C.knowledgeVersionMarkdownPath(knowledgeDir, committedDocId, committedVerId), '# Committed');
    });
    expect(existsSync(committedDir)).toBe(true);
  });

  function makeQuotaRaceDb(baseId: string, txDocsCount: number) {
    let inTx = false;
    let sawBaseForUpdate = false;

    const fakeDb = {
      select: () => {
        let table: unknown = null;
        let usedForUpdate = false;
        let usedGroupBy = false;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === schema.knowledgeBases) {
            if (inTx && usedForUpdate) sawBaseForUpdate = true;
            return [{ id: baseId, ownerBusinessId: 'biz_1', status: 'active' }];
          }
          if (table === schema.budgetLimits) {
            return [
              { scopeKind: 'knowledge_base', scopeId: baseId, metric: 'documents', limitValue: '1', enabled: true },
            ];
          }
          if (table === schema.knowledgeDocuments) {
            return usedGroupBy ? [{ id: baseId, used: inTx ? txDocsCount : 0 }] : [];
          }
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: () => chain,
            orderBy: () => chain,
            groupBy: () => ((usedGroupBy = true), run()),
            for: () => ((usedForUpdate = true), chain),
            limit: () => chain,
          },
        );
        return chain;
      },
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
        inTx = true;
        try {
          return await fn(fakeDb);
        } finally {
          inTx = false;
        }
      },
    } as unknown as Database;

    return {
      db: fakeDb,
      sawBaseForUpdate: () => sawBaseForUpdate,
    };
  }

  test('ingestNewDocument re-checks quota inside transaction under base lock and preserves content-addressed blobs on tx rollback', async () => {
    const knowledgeDir = makeTempDir('agentport-kb-ingest-');
    const baseId = newId('knowledgeBase');
    const sharedBytes = Buffer.from('already-in-another-base', 'utf8');
    const freshBytes = Buffer.from('fresh-upload-fails-tx-quota', 'utf8');
    const sharedSha = await storeBlob(knowledgeDir, sharedBytes);
    const sharedPath = C.knowledgeBlobPath(knowledgeDir, sharedSha);
    const freshPath = C.knowledgeBlobPath(knowledgeDir, C.sha256Hex(freshBytes));

    const { db: fakeDb, sawBaseForUpdate } = makeQuotaRaceDb(baseId, 1);

    const ctx = makeContext(fakeDb, {
      config: {
        WORKSPACES_DIR: tmpdir(),
        KNOWLEDGE_DIR: knowledgeDir,
        APP_SECRET_KEY,
        NODE_ENV: 'test',
      } as RequestContext['config'],
    });

    expect(
      await captureError(
        ingestNewDocument(ctx, {
          baseId,
          folderId: null,
          title: 'Fresh',
          sourceType: 'upload',
          mimeType: 'text/plain',
          originalFilename: 'fresh.txt',
          data: freshBytes,
          withInput: false,
          auditAction: 'knowledge.document.uploaded',
          auditInput: {},
        }),
      ),
    ).toMatchObject({ code: 'BUDGET_EXCEEDED', status: 409 });
    expect(sawBaseForUpdate()).toBe(true);
    expect(existsSync(freshPath)).toBe(true);
    expect(readFileSync(freshPath, 'utf8')).toBe('fresh-upload-fails-tx-quota');

    expect(
      await captureError(
        ingestNewDocument(ctx, {
          baseId,
          folderId: null,
          title: 'Shared',
          sourceType: 'upload',
          mimeType: 'text/plain',
          originalFilename: 'shared.txt',
          data: sharedBytes,
          withInput: false,
          auditAction: 'knowledge.document.uploaded',
          auditInput: {},
        }),
      ),
    ).toMatchObject({ code: 'BUDGET_EXCEEDED', status: 409 });
    expect(existsSync(sharedPath)).toBe(true);
    expect(readFileSync(sharedPath, 'utf8')).toBe('already-in-another-base');
  });

  test('createFaq removes per-ID private document directory on tx quota rollback while preserving content-addressed FAQ blob', async () => {
    const knowledgeDir = makeTempDir('agentport-kb-faq-rollback-');
    const baseId = newId('knowledgeBase');
    const { db: fakeDb, sawBaseForUpdate } = makeQuotaRaceDb(baseId, 1);
    const ctx = makeContext(fakeDb, {
      config: {
        WORKSPACES_DIR: tmpdir(),
        KNOWLEDGE_DIR: knowledgeDir,
        APP_SECRET_KEY,
        NODE_ENV: 'test',
      } as RequestContext['config'],
    });

    const faqInput = {
      question: 'What is rollback?',
      similarQuestions: [],
      answers: ['Clean private dirs only.'],
      isRecommended: false,
      enabled: true,
    };
    const expectedJson = JSON.stringify(
      {
        question: faqInput.question,
        similarQuestions: [],
        negativeQuestions: [],
        answers: faqInput.answers,
        answerStrategy: 'all',
        isRecommended: false,
      },
      null,
      2,
    );
    const blobPath = C.knowledgeBlobPath(knowledgeDir, C.sha256Hex(expectedJson));

    expect(
      await captureError(
        call(
          baseFaqHandlers.createFaq,
          { params: { id: baseId }, body: { folderId: null, faq: faqInput } },
          { context: ctx },
        ),
      ),
    ).toMatchObject({ code: 'BUDGET_EXCEEDED', status: 409 });

    expect(sawBaseForUpdate()).toBe(true);
    expect(readdirSync(join(knowledgeDir, 'docs'))).toEqual([]);
    expect(existsSync(blobPath)).toBe(true);
    expect(readFileSync(blobPath, 'utf8')).toBe(expectedJson);
  });
});

describe('memoryReviews auth-before-budget ordering', () => {
  test('returns 404 before querying budget_limits when caller lacks agents.use access', async () => {
    const agentId = newId('agent');
    const convId = newId('conversation');
    let touchedBudget = false;
    const fakeDb = {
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
    } as unknown as Database;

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

describe('wiki duplicate publish 23505 recovery & error masking regressions', () => {
  test('wiki publish recovers from 23505 race on first createDocument by updating existing wiki doc', async () => {
    const knowledgeDir = makeTempDir('agentport-wiki-race-');
    const baseId = newId('knowledgeBase');
    const pageId = newId('knowledgeWikiPage');
    const verId = newId('knowledgeWikiVersion');
    const existingDocId = newId('knowledgeDocument');

    let docInsertCalls = 0;
    const docs: Array<Record<string, unknown>> = [];
    const jobs: Array<Record<string, unknown>> = [];
    const audits: Array<Record<string, unknown>> = [];

    const pageRow = {
      id: pageId,
      baseId,
      slug: 'architecture',
      title: 'Architecture',
      parentId: null,
      position: 0,
      status: 'draft',
      currentVersionId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const wikiVerRow = {
      id: verId,
      pageId,
      version: 1,
      markdown: '# Architecture\nDetails',
      sourceChunkIds: [],
      model: 'manual',
      generatedBy: 'manual',
      createdAt: new Date(),
    };

    const fakeDb = {
      select: () => {
        let table: unknown = null;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === schema.knowledgeWikiPages) return [pageRow];
          if (table === schema.knowledgeBases) return [{ id: baseId, ownerBusinessId: 'biz_1', status: 'active' }];
          if (table === schema.knowledgeWikiVersions) return [wikiVerRow];
          if (table === schema.knowledgeDocuments) return docs;
          if (table === schema.auditLog) return [];
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: () => chain,
            orderBy: () => chain,
            for: () => chain,
            limit: () => chain,
          },
        );
        return chain;
      },
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown>) => {
          const execInsert = async () => {
            if (table === schema.knowledgeDocuments) {
              docInsertCalls += 1;
              if (docInsertCalls === 1) {
                docs.push({
                  id: existingDocId,
                  baseId,
                  folderId: null,
                  title: 'Architecture',
                  sourceType: 'manual',
                  contentKind: 'wiki',
                  currentVersionId: null,
                  metadata: { wikiPageId: pageId, wikiVersionId: verId },
                  createdAt: new Date(),
                  updatedAt: new Date(),
                });
                const pgErr = Object.assign(new Error('duplicate key'), { errno: '23505' });
                throw pgErr;
              }
            }
            if (table === schema.knowledgeJobs) jobs.push(vals);
            if (table === schema.auditLog) audits.push(vals);
            return [vals];
          };
          const p = execInsert();
          return Object.assign(p, { returning: () => p });
        },
      }),
      update: (table: unknown) => ({
        set: (vals: Record<string, unknown>) => ({
          where: () => {
            const runUpd = async () => {
              if (table === schema.knowledgeWikiPages) return [{ ...pageRow, ...vals }];
              if (table === schema.knowledgeDocuments && docs[0]) {
                Object.assign(docs[0], vals);
                return [docs[0]];
              }
              return [];
            };
            const p = runUpd();
            return Object.assign(p, { returning: () => p });
          },
        }),
      }),
      delete: () => ({ where: async () => ({ count: 0 }) }),
      execute: async () => [],
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(fakeDb),
    } as unknown as Database;

    const ctx = makeContext(fakeDb, {
      config: {
        WORKSPACES_DIR: tmpdir(),
        KNOWLEDGE_DIR: knowledgeDir,
        APP_SECRET_KEY,
        NODE_ENV: 'test',
      } as RequestContext['config'],
    });

    const published = await call(
      wikiHandlers.publish,
      { params: { pageId }, body: { versionId: verId } },
      { context: ctx },
    );

    expect(published.id).toBe(pageId);
    expect(docInsertCalls).toBe(1);
    expect(docs).toHaveLength(1);
    expect(jobs).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });

  test('sources.update fails loudly on corrupted secretsEncrypted instead of masking to null', async () => {
    const baseId = newId('knowledgeBase');
    const sourceId = newId('knowledgeSource');
    const fakeDb = {
      select: () => {
        let table: unknown = null;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === schema.knowledgeSources) {
            return [
              {
                id: sourceId,
                baseId,
                name: 'broken-github',
                type: 'github',
                config: { projectId: 'org/repo' },
                secretsEncrypted: 'not-valid-ciphertext',
                status: 'active',
                syncCron: null,
              },
            ];
          }
          if (table === schema.knowledgeBases) return [{ id: baseId, ownerBusinessId: 'biz_1' }];
          if (table === schema.knowledgeSourceRanges) {
            return [
              {
                id: newId('knowledgeSourceRange'),
                sourceId,
                kind: 'github_repo',
                externalId: 'org/repo',
                ref: null,
                paths: [],
                enabled: true,
              },
            ];
          }
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: () => chain,
            orderBy: () => chain,
            limit: () => run(),
          },
        );
        return chain;
      },
    } as unknown as Database;

    expect(
      await captureError(
        call(
          sourceHandlers.update,
          { params: { sourceId }, body: { name: 'renamed', config: { projectId: 'org/repo' } } },
          { context: makeContext(fakeDb) },
        ),
      ),
    ).toBeInstanceOf(Error);
  });

  test('faqBatch propagates DB error from getDocumentsByIds instead of converting to NOT_FOUND', async () => {
    const baseId = newId('knowledgeBase');
    const docId = newId('knowledgeDocument');
    const dbErr = new Error('simulated connection loss');
    const fakeDb = {
      select: () => {
        let table: unknown = null;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === schema.knowledgeBases) return [{ id: baseId, ownerBusinessId: 'biz_1' }];
          if (table === schema.knowledgeDocuments) throw dbErr;
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: () => chain,
            limit: () => run(),
          },
        );
        return chain;
      },
    } as unknown as Database;

    expect(
      await captureError(
        call(
          baseFaqHandlers.faqBatch,
          { params: { id: baseId }, body: { action: 'delete', items: [{ documentId: docId }] } },
          { context: makeContext(fakeDb) },
        ),
      ),
    ).toBe(dbErr);
  });

  test('documentManualHandlers.manual reads draft directly without a 200-version limit blind spot', async () => {
    const knowledgeDir = makeTempDir('agentport-manual-draft-');
    const baseId = newId('knowledgeBase');
    const docId = newId('knowledgeDocument');
    const draftVerId = newId('knowledgeVersion');
    const mdPath = C.knowledgeVersionMarkdownPath(knowledgeDir, docId, draftVerId);
    mkdirSync(join(knowledgeDir, 'docs', docId, draftVerId), { recursive: true });
    writeFileSync(mdPath, '# Draft v250');

    let sawDraftQueryWithOrderAndLimit1 = false;
    const fakeDb = {
      select: () => {
        let table: unknown = null;
        let whereSql: SQL | undefined;
        let hasOrder = false;
        let limitVal: number | undefined;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          const q = whereSql ? dialect.sqlToQuery(whereSql) : { sql: '', params: [] as unknown[] };
          if (table === schema.knowledgeDocuments) {
            return [
              {
                id: docId,
                baseId,
                sourceType: 'manual',
                contentKind: 'document',
                currentVersionId: newId('knowledgeVersion'),
                metadata: {},
              },
            ];
          }
          if (table === schema.knowledgeBases) return [{ id: baseId, ownerBusinessId: 'biz_1' }];
          if (table === schema.knowledgeJobs) return [];
          if (table === schema.knowledgeDocumentVersions) {
            if (q.sql.includes("publication' = 'draft'") && hasOrder && limitVal === 1) {
              sawDraftQueryWithOrderAndLimit1 = true;
            }
            return [{ id: draftVerId }];
          }
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: (w: SQL | undefined) => ((whereSql = w), chain),
            orderBy: () => ((hasOrder = true), chain),
            limit: (n: number) => ((limitVal = n), chain),
          },
        );
        return chain;
      },
    } as unknown as Database;

    const ctx = makeContext(fakeDb, {
      config: {
        WORKSPACES_DIR: tmpdir(),
        KNOWLEDGE_DIR: knowledgeDir,
        APP_SECRET_KEY,
        NODE_ENV: 'test',
      } as RequestContext['config'],
    });

    const out = await call(documentManualHandlers.manual, { params: { documentId: docId } }, { context: ctx });
    expect(sawDraftQueryWithOrderAndLimit1).toBe(true);
    expect(out).toMatchObject({ content: '# Draft v250', versionId: draftVerId, status: 'draft' });
  });

  test('writes transactional audits for modelProfiles create/update/remove, jobs cancel, and sources create', async () => {
    const baseId = newId('knowledgeBase');
    const profileId = newId('knowledgeModelProfile');
    const jobId = newId('knowledgeJob');
    const auditActionsInTx: string[] = [];
    let txDepth = 0;

    const jobRow = {
      id: jobId,
      type: 'reindex' as const,
      baseId,
      documentId: null,
      sourceId: null,
      status: 'queued' as const,
      step: null,
      error: null,
      progress: 0,
      attempts: 0,
      result: null,
      payload: { type: 'reindex' as const, baseId, chunksOnly: true, confirmOverwriteManualChunks: false },
      startedAt: null,
      endedAt: null,
      createdAt: new Date(),
    };
    const profileRow = {
      id: profileId,
      name: 'embed-main',
      kind: 'embedding' as const,
      endpointUrl: 'https://models.example.com/v1',
      model: 'text-embedding-3-small',
      embeddingProtocol: 'openai' as const,
      dimensions: S.KNOWLEDGE_EMBEDDING_DIMENSIONS,
      imageInputEnabled: false,
      enabled: true,
      secretsEncrypted: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const fakeDb = {
      select: () => {
        let table: unknown = null;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === schema.knowledgeBases) return [{ id: baseId, ownerBusinessId: 'biz_1', status: 'active' }];
          if (table === schema.knowledgeModelProfiles) return [profileRow];
          if (table === schema.knowledgeJobs) return [jobRow];
          if (table === schema.auditLog) return [];
          return [];
        };
        const chain = Object.assign(
          Promise.resolve().then(() => run()),
          {
            from: (t: unknown) => ((table = t), chain),
            where: () => chain,
            orderBy: () => chain,
            for: () => chain,
            limit: () => chain,
          },
        );
        return chain;
      },
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown> | Array<Record<string, unknown>>) => {
          const rows = Array.isArray(vals) ? vals : [vals];
          const runIns = async () => {
            if (table === schema.auditLog && txDepth > 0) {
              for (const r of rows) auditActionsInTx.push(String(r.action));
            }
            if (table === schema.knowledgeModelProfiles) return rows.map((r) => ({ ...profileRow, ...r }));
            if (table === schema.knowledgeSources) {
              return rows.map((r) => ({
                ...r,
                status: 'active',
                cursor: null,
                lastSyncAt: null,
                lastSyncStatus: null,
                lastError: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              }));
            }
            if (table === schema.knowledgeSourceRanges) return rows;
            return rows;
          };
          const p = runIns();
          return Object.assign(p, { returning: () => p });
        },
      }),
      update: (table: unknown) => ({
        set: (vals: Record<string, unknown>) => ({
          where: () => {
            const runUpd = async () => {
              if (table === schema.knowledgeModelProfiles) return [{ ...profileRow, ...vals }];
              if (table === schema.knowledgeJobs) return [{ ...jobRow, ...vals }];
              return [];
            };
            const p = runUpd();
            return Object.assign(p, { returning: () => p });
          },
        }),
      }),
      delete: () => ({ where: async () => ({ count: 1 }) }),
      execute: async () => [{ referenced: false }],
      transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
        txDepth += 1;
        try {
          return await fn(fakeDb);
        } finally {
          txDepth -= 1;
        }
      },
    } as unknown as Database;

    const ctx = makeContext(fakeDb);
    await call(
      modelProfileHandlers.create,
      {
        body: {
          name: 'embed-main',
          kind: 'embedding',
          endpointUrl: 'http://127.0.0.1:8080/v1',
          model: 'text-embedding-3-small',
          embeddingProtocol: 'openai',
          imageInputEnabled: false,
          enabled: true,
        },
      },
      { context: ctx },
    );
    await call(
      modelProfileHandlers.update,
      { params: { profileId }, body: { name: 'embed-renamed' } },
      { context: ctx },
    );
    await call(modelProfileHandlers.remove, { params: { profileId } }, { context: ctx });
    await call(jobHandlers.cancel, { params: { jobId } }, { context: ctx });
    await call(
      baseSourceHandlers.createSource,
      {
        params: { id: baseId },
        body: {
          type: 'github',
          name: 'docs-repo',
          config: { projectId: 'org/docs' },
          secrets: { token: 'ghp_test_token' },
          ranges: [{ kind: 'github_repo', externalId: 'org/docs', ref: null, paths: [], enabled: true }],
        },
      },
      { context: ctx },
    );

    expect(auditActionsInTx).toEqual([
      'knowledge.model_profile.created',
      'knowledge.model_profile.updated',
      'knowledge.model_profile.deleted',
      'knowledge.job.cancelled',
      'knowledge.source.created',
    ]);
  });
});
