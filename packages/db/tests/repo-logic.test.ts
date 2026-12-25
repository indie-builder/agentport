import { describe, expect, test } from 'bun:test';

import { AppError, sha256Hex } from '@agentport/core';
import { encodeCursor } from '@agentport/shared';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { type Database, isoDateParams, type Transaction } from '../src/client.js';
import { BUSINESS_ID_COLUMNS, findMissingBusinessIds } from '../src/repo/access.js';
import { retryOnVersionConflict } from '../src/repo/agents-versions.js';
import { batchDeleteConversations, setConversationPinned } from '../src/repo/chat-conversations.js';
import { isFkViolation, lockAgentTree } from '../src/repo/crud.js';
import { listEmbedChannels } from '../src/repo/embed-channels.js';
import { getSystemSettings } from '../src/repo/governance-settings.js';
import { assertRunBudget, getAgentBudgetStatus, listBudgetStatuses } from '../src/repo/governance.js';
import { listImChannels } from '../src/repo/im-channels.js';
import { touchApiToken } from '../src/repo/integrations.js';
import { consumeInviteAtomic } from '../src/repo/invite-links.js';
import { getBaseListStats } from '../src/repo/knowledge-bases.js';
import {
  getParentContentsByOrdinal,
  listChunkSummaries,
  listImageAssets,
  updateChunkQuestions,
} from '../src/repo/knowledge-chunks.js';
import {
  getDocumentChunkCounts,
  listDocuments,
  listFaqDocuments,
  moveDocumentsToBase,
  updateDocumentCustomMetadata,
} from '../src/repo/knowledge-docs.js';
import { listJobs, updateJobSpans } from '../src/repo/knowledge-sync.js';
import { chainHash, detailValue, verifyAuditChain, writeAuditInTx } from '../src/repo/ops-audit.js';
import { claimScheduleTrigger, pruneOrphanMessages, pruneRuns } from '../src/repo/ops.js';
import { deleteRuntimeEnvironment, listHistoricalProviderDestinations } from '../src/repo/platform.js';
import { providerMonthlyCostUsd } from '../src/repo/provider-usage.js';
import { isRunBoundToServer } from '../src/repo/runs.js';
import { getApprovedPolicyApprovalForConversation } from '../src/repo/security.js';
import { listByUser as listUserEnvVars } from '../src/repo/user-env-vars.js';
import * as S from '../src/schema.js';

const dialect = new PgDialect();

function pgUniqueVersionErr(constraint = 'agent_versions_agent_version_idx', errno = '23505') {
  return Object.assign(new Error('duplicate key value violates unique constraint'), { errno, constraint });
}

describe('ops-audit detailValue & hash-chain v2', () => {
  test('preserves string/null fields and coerces finite numbers, booleans, and nested values', () => {
    const res = detailValue({
      policyId: 'pol_1',
      note: null,
      version: 3,
      enabled: true,
      disabled: false,
      ratio: 0.25,
      omit: undefined,
      nonFinite: Infinity,
      at: new Date('2026-01-02T03:04:05.000Z'),
      tags: ['b', 'a'],
      nested: { z: 2, a: 1 },
    });

    expect(res).toEqual({
      policyId: 'pol_1',
      note: null,
      version: '3',
      enabled: 'true',
      disabled: 'false',
      ratio: '0.25',
      nonFinite: null,
      at: '2026-01-02T03:04:05.000Z',
      tags: '["b","a"]',
      nested: '{"a":1,"z":2}',
    });
  });

  test('returns null for nullish, primitive, array, or unserializable detail values', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(detailValue(null)).toBeNull();
    expect(detailValue(undefined)).toBeNull();
    expect(detailValue('text')).toBeNull();
    expect(detailValue(42)).toBeNull();
    expect(detailValue(['a'])).toBeNull();
    expect(detailValue(circular)).toBeNull();
  });

  test('writeAuditInTx produces valid canonical v2 hash chain (including null detail) verified by verifyAuditChain', async () => {
    type StoredAudit = typeof S.auditLog.$inferSelect;
    const stored: StoredAudit[] = [];

    const tx = {
      execute: async () => [],
      select: (cols: Record<string, unknown>) => ({
        from: () => ({
          orderBy: () => ({
            limit: async () => {
              if ('hash' in cols && Object.keys(cols).length === 1) {
                const last = stored.at(-1);
                return last ? [{ hash: last.hash }] : [];
              }
              return [];
            },
          }),
        }),
      }),
      insert: () => ({
        values: async (rows: Array<typeof S.auditLog.$inferInsert>) => {
          for (const row of rows) {
            stored.push({
              id: row.id,
              actor: row.actor ?? 'system',
              actorKind: row.actorKind ?? 'service',
              subjectBusinessId: row.subjectBusinessId ?? null,
              action: row.action,
              target: row.target ?? null,
              inputDigest: row.inputDigest ?? null,
              detail: row.detail ?? null,
              status: row.status,
              durationMs: row.durationMs ?? null,
              requestId: row.requestId ?? null,
              createdAt: row.createdAt ?? new Date(),
              prevHash: row.prevHash ?? null,
              hash: row.hash,
              chainSeq: stored.length + 1,
            });
          }
        },
      }),
    } as unknown as Transaction;

    await writeAuditInTx(tx, {
      actor: 'user_1',
      action: 'security.tool_policy.updated',
      target: 'pol_1',
      status: 'ok',
      detail: { policyId: 'pol_1', version: 2, enabled: true, note: null },
    });
    await writeAuditInTx(tx, {
      actor: 'system',
      action: 'maintenance.pruned',
      status: 'ok',
      detail: { runsDeleted: 12, dryRun: false },
    });
    await writeAuditInTx(tx, {
      actor: 'system',
      action: 'auth.logout',
      status: 'ok',
    });

    expect(stored).toHaveLength(3);
    expect(stored[0]!.detail).toEqual({ policyId: 'pol_1', version: '2', enabled: 'true', note: null });
    expect(stored[1]!.detail).toEqual({ runsDeleted: '12', dryRun: 'false' });
    expect(stored[2]!.detail).toBeNull();
    expect(stored[0]!.hash).toBe(chainHash(stored[0]!));
    expect(stored[1]!.prevHash).toBe(stored[0]!.hash);
    expect(stored[2]!.prevHash).toBe(stored[1]!.hash);
    // Verify null-detail rows strictly use v2 format [2, ..., "null"] rather than v1 array
    const nullRow = stored[2]!;
    expect(nullRow.hash).toBe(
      sha256Hex(
        JSON.stringify([
          2,
          nullRow.prevHash,
          nullRow.id,
          nullRow.actor,
          nullRow.actorKind,
          nullRow.subjectBusinessId,
          nullRow.action,
          nullRow.target,
          nullRow.inputDigest,
          nullRow.status,
          nullRow.durationMs,
          nullRow.requestId,
          nullRow.createdAt.toISOString(),
          'null',
        ]),
      ),
    );

    const verifyWhereSql: string[] = [];
    const db = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            verifyWhereSql.push(dialect.sqlToQuery(cond).sql);
            return {
              orderBy: () => ({
                limit: async (limit: number) =>
                  stored.slice(0, limit).map((row) => ({
                    ...row,
                    detailType: row.detail === null ? null : 'object',
                  })),
              }),
            };
          },
        }),
      }),
    } as unknown as Database;

    const okRes = await verifyAuditChain(db);
    expect(okRes).toEqual({ ok: true, checked: 3, brokenSeq: null, nextAfterSeq: null, complete: true });
    expect(verifyWhereSql[0]).not.toContain('is not null');

    stored[1] = { ...stored[1]!, detail: { runsDeleted: '999', dryRun: 'false' } };
    const tampered = await verifyAuditChain(db);
    expect(tampered).toEqual({ ok: false, checked: 1, brokenSeq: '2', nextAfterSeq: null, complete: false });
  });
});

describe('access.ts business ID column registry', () => {
  test('includes all required tables with zero duplicate columns', () => {
    const keys = BUSINESS_ID_COLUMNS.map((col) => `${getTableName(col.table)}.${col.name}`);
    expect(new Set(keys).size).toBe(keys.length);

    const required = [
      'channels.created_by',
      'channel_members.business_id',
      'channel_messages.author_business_id',
      'api_tokens.owner_business_id',
      'webhook_endpoints.owner_business_id',
      'embed_channels.created_by',
      'user_env_vars.user_id',
      'notifications.business_id',
    ];
    for (const k of required) expect(keys).toContain(k);

    const byKey = new Map(BUSINESS_ID_COLUMNS.map((col) => [`${getTableName(col.table)}.${col.name}`, col]));
    expect(byKey.get('channels.created_by')?.notNull).toBe(true);
    expect(byKey.get('channel_members.business_id')?.notNull).toBe(true);
    expect(byKey.get('channel_messages.author_business_id')?.notNull).toBe(false);
    expect(byKey.get('api_tokens.owner_business_id')?.notNull).toBe(true);
    expect(byKey.get('webhook_endpoints.owner_business_id')?.notNull).toBe(true);
    expect(byKey.get('notifications.business_id')?.notNull).toBe(true);
  });

  test('findMissingBusinessIds queries every registered table when missing from users', async () => {
    const executedSql: string[] = [];
    const db = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      execute: async (query: SQL) => {
        executedSql.push(dialect.sqlToQuery(query).sql);
        return [{ id: 'biz_from_channel' }];
      },
    } as unknown as Database;

    const missing = await findMissingBusinessIds(db, ['biz_from_channel', 'biz_unknown']);
    expect(missing).toEqual(['biz_unknown']);
    expect(executedSql).toHaveLength(1);
    const unionSql = executedSql[0]!;
    for (const tbl of [
      '"channels"',
      '"channel_members"',
      '"channel_messages"',
      '"api_tokens"',
      '"webhook_endpoints"',
      '"notifications"',
    ]) {
      expect(unionSql).toContain(tbl);
    }
    expect(unionSql).toContain('"channel_messages"."author_business_id" is not null');
  });
});

describe('agents-versions retryOnVersionConflict', () => {
  test('retries up to 4 times on PG 23505 agent_versions_agent_version_idx and succeeds on 5th try', async () => {
    let calls = 0;
    const out = await retryOnVersionConflict(async () => {
      calls += 1;
      if (calls <= 4) throw pgUniqueVersionErr();
      return 'ok';
    });
    expect(out).toBe('ok');
    expect(calls).toBe(5);
  });

  test('throws retryable CONFLICT AppError after 4 retries fail', async () => {
    let calls = 0;
    let caught: unknown;
    try {
      await retryOnVersionConflict(async () => {
        calls += 1;
        throw pgUniqueVersionErr();
      });
    } catch (err) {
      caught = err;
    }
    expect(calls).toBe(5);
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('CONFLICT');
    expect((caught as AppError).retryable).toBe(true);
  });

  test('rethrows unrelated errors immediately without retrying', async () => {
    let calls = 0;
    const otherErr = pgUniqueVersionErr('some_other_idx', '23505');
    let caught: unknown;
    try {
      await retryOnVersionConflict(async () => {
        calls += 1;
        throw otherErr;
      });
    } catch (err) {
      caught = err;
    }
    expect(calls).toBe(1);
    expect(caught).toBe(otherErr);
  });
});

describe('integrations touchApiToken & ops guards', () => {
  test('touchApiToken adds 60-second SQL throttle predicate', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: async (cond: SQL) => {
            const q = dialect.sqlToQuery(
              // Build equivalent update filter SQL via dialect directly
              cond,
            );
            queries.push({ sql: q.sql, params: q.params });
            expect(table).toBe(S.apiTokens);
            expect(values.lastUsedAt).toBeDefined();
          },
        }),
      }),
    } as unknown as Database;

    await touchApiToken(db, 'tok_123');
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toContain('"api_tokens"."last_used_at" is null');
    expect(queries[0]!.sql).toContain("interval '60 seconds'");
    expect(queries[0]!.params).toContain('tok_123');
  });

  test('claimScheduleTrigger does not update last_run_at when budget is exceeded', async () => {
    const updatedTables: unknown[] = [];
    const scheduleRow = {
      id: 'sch_1',
      agentId: 'ag_1',
      name: 'Daily',
      createdBy: 'biz_1',
      executeAsBusinessId: 'biz_1',
      cron: '0 * * * *',
      prompt: 'hi',
      timezone: 'UTC',
      missedPolicy: 'skip' as const,
      enabled: true,
      lastRunAt: null,
      nextDueAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const agentRow = {
      id: 'ag_1',
      enabled: true,
      archivedAt: null,
      deletedAt: null,
      model: 'claude-sonnet-4-5',
      publishedVersion: null,
    };
    const budgetRow = {
      id: 'bgt_1',
      scopeKind: 'user',
      scopeId: 'biz_1',
      metric: 'cost_usd_month',
      limitValue: '10.00',
      alertRatio: '0.80',
      enabled: true,
    };

    const makeChain = (rows: unknown[]) => {
      const result: Promise<unknown[]> & {
        limit: () => typeof result;
        for: () => typeof result;
        orderBy: () => typeof result;
        groupBy: () => typeof result;
      } = Object.assign(Promise.resolve(rows), {
        limit: () => result,
        for: () => result,
        orderBy: () => result,
        groupBy: () => result,
      });
      return result;
    };

    const tx = {
      execute: async () => [],
      select: (cols?: Record<string, unknown>) => ({
        from: (table: unknown) => ({
          where: () => {
            if (cols && 'v' in cols && Object.keys(cols).length === 1) {
              return makeChain(table === S.agentSchedules ? [{ v: 'ag_1' }] : [{ v: null }]);
            }
            if (cols && 'id' in cols && 'used' in cols) {
              return makeChain([{ id: 'biz_1', used: 15 }]);
            }
            if (table === S.agentSchedules) return makeChain([scheduleRow]);
            if (table === S.agents) return makeChain([agentRow]);
            if (table === S.budgetLimits) return makeChain([budgetRow]);
            return makeChain([]);
          },
        }),
      }),
      update: (table: unknown) => {
        updatedTables.push(table);
        return {
          set: () => ({
            where: () => ({
              returning: async () => [scheduleRow],
            }),
          }),
        };
      },
    } as unknown as Transaction;

    const db = {
      transaction: async <T>(fn: (t: Transaction) => Promise<T>) => fn(tx),
    } as unknown as Database;

    const status = await claimScheduleTrigger(db, {
      scheduleId: 'sch_1',
      runId: 'run_1',
      conversationId: 'conv_1',
      messageId: 'msg_1',
      prompt: 'hi',
      triggerAt: Date.now(),
    });

    expect(status).toBe('budget_exceeded');
    expect(updatedTables).toEqual([]);
  });

  const expectReviewProtectionSql = (sqlText: string, convCol: string, idCol: string) => {
    expect(sqlText).toContain(
      `exists (select 1 from "memory_reviews" rev where rev.decision in ('pending', 'applied') and (`,
    );
    expect(sqlText).toContain(
      `rev.proposal is not null and rev.proposal->'evidence' @> jsonb_build_array(jsonb_build_object('messageId', ${idCol}))`,
    );
    expect(sqlText).toContain(
      `rev.decision = 'pending' and rev.sources @> jsonb_build_array(jsonb_build_object('conversationId', ${convCol}))`,
    );
    expect(sqlText).toContain(
      `rev.decision = 'applied' and (rev.sources @> jsonb_build_array(jsonb_build_object('conversationId', ${convCol}, 'fromMessageId', ${idCol})) or rev.sources @> jsonb_build_array(jsonb_build_object('conversationId', ${convCol}, 'throughMessageId', ${idCol})))`,
    );
    expect(sqlText).not.toContain('rejected');
  };

  test('pruneRuns SQL protects pending conversation/evidence and applied anchors/evidence without protecting rejected reviews', async () => {
    const queries: string[] = [];
    const db = {
      execute: async (query: SQL) => {
        queries.push(dialect.sqlToQuery(query).sql);
        return [{ runs: 0, messages: 0 }];
      },
    } as unknown as Database;

    await pruneRuns(db, 30, { retainedMessageIds: [] });
    expect(queries).toHaveLength(1);
    const sqlText = queries[0]!;
    expect(sqlText).toContain('not exists (select 1 from "memory_reviews" rev where rev.run_id = r.id)');
    expectReviewProtectionSql(sqlText, '"messages"."conversation_id"', '"messages"."id"');
  });

  test('pruneOrphanMessages SQL protects pending conversation/evidence and applied anchors/evidence without protecting rejected reviews', async () => {
    const queries: string[] = [];
    const db = {
      execute: async (query: SQL) => {
        queries.push(dialect.sqlToQuery(query).sql);
        return Object.assign([], { count: 0 });
      },
    } as unknown as Database;

    const deleted = await pruneOrphanMessages(db, 30, { retainedMessageIds: [] });
    expect(deleted).toBe(0);
    expect(queries).toHaveLength(1);
    expectReviewProtectionSql(queries[0]!, 'm.conversation_id', 'm.id');
  });

  test('deleteRuntimeEnvironment maps both PG 23001 (RESTRICT) and 23503 (FK) to CONFLICT', async () => {
    for (const errno of ['23001', '23503']) {
      const err = Object.assign(new Error('fk violation'), { errno });
      expect(isFkViolation(err)).toBe(true);
      const db = {
        transaction: async () => {
          throw err;
        },
      } as unknown as Database;
      let caught: unknown;
      try {
        await deleteRuntimeEnvironment(db, 'rte_1');
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).code).toBe('CONFLICT');
    }
    expect(isFkViolation(Object.assign(new Error('unique'), { errno: '23505' }))).toBe(false);
  });

  test('lockAgentTree uses unified text[] unnest advisory lock query', async () => {
    const queries: string[] = [];
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => [{ v: 'agt_child' }],
          }),
        }),
      }),
      execute: async (query: SQL) => {
        queries.push(dialect.sqlToQuery(query).sql);
        return [];
      },
    } as unknown as Transaction;

    await lockAgentTree(tx, 'agt_parent');
    expect(queries).toEqual([
      'select pg_advisory_xact_lock_shared(hashtextextended(k, 0)) from unnest($1::text[]) as k',
    ]);
  });

  test('Wave 2 DB single-track repos: strict 3-tuple cursor, FAQ filter, server_ids scope, provider destination, and failover usage', async () => {
    // 1. listDocuments rejects raw ID cursor on default created/desc sort and emits 3-tuple cursor
    const fakeDoc = { id: 'kdoc_1', createdAt: new Date('2026-01-01T00:00:00.000Z') };
    const docDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => [fakeDoc, { id: 'kdoc_2', createdAt: new Date('2026-01-01T00:00:00.000Z') }],
            }),
          }),
        }),
      }),
    } as unknown as Database;
    expect(await listDocuments(docDb, { baseId: 'kb_1', cursor: 'kdoc_1', limit: 1 })).toBeNull();
    const page = await listDocuments(docDb, { baseId: 'kb_1', limit: 1 });
    expect(page?.nextCursor).toBe(encodeCursor(['created', 'desc', 'kdoc_1']));

    // 2. listFaqDocuments omits legacy coalesce(..., 'true') fallback
    const faqWhereSql: string[] = [];
    const faqDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            faqWhereSql.push(dialect.sqlToQuery(cond).sql);
            return { orderBy: () => ({ limit: async () => [] }) };
          },
        }),
      }),
    } as unknown as Database;
    await listFaqDocuments(faqDb, { baseId: 'kb_1', isRecommended: true, limit: 10 });
    expect(faqWhereSql[0]).not.toContain('coalesce');

    // 3. isRunBoundToServer queries server_ids directly without live-table fallback
    const runScopeSql: string[] = [];
    const runDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            runScopeSql.push(dialect.sqlToQuery(cond).sql);
            return { limit: async () => [{ x: 1 }] };
          },
        }),
      }),
    } as unknown as Database;
    expect(await isRunBoundToServer(runDb, 'run_1', 'srv_1')).toBe(true);
    expect(runScopeSql[0]).toContain('"agent_runs"."server_ids" @>');
    expect(runScopeSql[0]).not.toContain('agent_servers');

    // 4. getApprovedPolicyApprovalForConversation reads conversations.provider_destination only (no policy_approvals fallback)
    let selectCount = 0;
    const secDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              selectCount += 1;
              return [{ v: null }];
            },
          }),
        }),
      }),
    } as unknown as Database;
    expect(await getApprovedPolicyApprovalForConversation(secDb, 'conv_1')).toBeUndefined();
    expect(selectCount).toBe(1);

    // 5. listHistoricalProviderDestinations queries policy_approvals directly without recursive CTE
    const histSql: string[] = [];
    const histDb = {
      selectDistinct: () => ({
        from: () => ({
          innerJoin: () => ({
            where: (cond: SQL) => {
              histSql.push(dialect.sqlToQuery(cond).sql);
              return { limit: async () => [] };
            },
          }),
        }),
      }),
    } as unknown as Database;
    expect(await listHistoricalProviderDestinations(histDb, 'conv_1', 'run_1')).toEqual([]);
    expect(histSql[0]).toContain('"agent_runs"."conversation_id"');
    expect(histSql[0]).not.toContain('recursive');

    // 6. providerMonthlyCostUsd fallback query filters provider_failovers > 0 without served_provider_id is null
    const usageSql: string[] = [];
    const usageDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            usageSql.push(dialect.sqlToQuery(cond).sql);
            return {
              groupBy: () =>
                Object.assign(Promise.resolve([]), {
                  as: () => ({
                    providerId: S.providerRequestLogs.providerId,
                    requests: S.agentRuns.providerFailovers,
                    totalRequests: S.agentRuns.providerFailovers,
                  }),
                }),
            };
          },
          leftJoinLateral: () => ({
            where: (cond: SQL) => {
              usageSql.push(dialect.sqlToQuery(cond).sql);
              return { groupBy: async () => [] };
            },
          }),
        }),
      }),
    } as unknown as Database;
    expect(await providerMonthlyCostUsd(usageDb, 'mp_1', new Date('2026-01-01'), new Date('2026-02-01'))).toBe(0);
    const failoverQuery = usageSql.find((q) => q.includes('provider_failovers" > 0'));
    expect(failoverQuery).toBeDefined();
    expect(failoverQuery).not.toContain('served_provider_id" is null');
  });

  test('Wave 3 single-source agent budgets: assertRunBudget, getAgentBudgetStatus, and listBudgetStatuses filters', async () => {
    // 1. assertRunBudget queries only budget_limits (never falls back to agents table)
    const queriedTables: unknown[] = [];
    const makeChain = (rows: unknown[]) => {
      const result: Promise<unknown[]> & {
        limit: () => typeof result;
        for: () => typeof result;
        orderBy: () => typeof result;
        groupBy: () => typeof result;
      } = Object.assign(Promise.resolve(rows), {
        limit: () => result,
        for: () => result,
        orderBy: () => result,
        groupBy: () => result,
      });
      return result;
    };
    const tx = {
      select: () => ({
        from: (table: unknown) => {
          queriedTables.push(table);
          return { where: () => makeChain([]) };
        },
      }),
    } as unknown as Transaction;
    expect(await assertRunBudget(tx, { agentId: 'agt_1', initiatedBy: null })).toBeNull();
    expect(queriedTables).toEqual([S.budgetLimits]);

    // 2. getAgentBudgetStatus returns unlimited when no enabled budget_limits row exists
    const makeBudgetDb = (limitRow: Record<string, unknown> | null, spent: number) =>
      ({
        select: () => ({
          from: (table: unknown) => ({
            where: () => {
              if (table === S.budgetLimits) return makeChain(limitRow ? [limitRow] : []);
              if (table === S.agentRuns) return makeChain(spent > 0 ? [{ id: 'agt_1', used: spent }] : []);
              return makeChain([]);
            },
          }),
        }),
      }) as unknown as Database;

    expect(await getAgentBudgetStatus(makeBudgetDb(null, 12.5), 'agt_1')).toMatchObject({
      budgetLimitId: null,
      limitUsd: null,
      alertRatio: null,
      spentUsd: 12.5,
      ratio: null,
      state: 'unlimited',
    });

    const blRow = { id: 'bl_01hzy9k3m2p4q5r6s7t8v9wxyz', limitValue: '100.0000', alertRatio: '0.800' };
    expect(await getAgentBudgetStatus(makeBudgetDb(blRow, 40), 'agt_1')).toMatchObject({
      budgetLimitId: blRow.id,
      limitUsd: 100,
      alertRatio: 0.8,
      spentUsd: 40,
      ratio: 0.4,
      state: 'ok',
    });
    expect(await getAgentBudgetStatus(makeBudgetDb(blRow, 80), 'agt_1')).toMatchObject({
      state: 'alert',
      ratio: 0.8,
    });
    expect(await getAgentBudgetStatus(makeBudgetDb(blRow, 100), 'agt_1')).toMatchObject({
      state: 'exceeded',
      ratio: 1,
    });
    expect(await getAgentBudgetStatus(makeBudgetDb({ ...blRow, limitValue: '0.0000' }, 0), 'agt_1')).toMatchObject({
      limitUsd: 0,
      ratio: null,
      state: 'exceeded',
    });

    // 3. listBudgetStatuses passes scopeKind & scopeId filters into SQL WHERE
    const listWhereSql: string[] = [];
    const listDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            listWhereSql.push(dialect.sqlToQuery(cond).sql);
            return { orderBy: () => ({ limit: async () => [] }) };
          },
        }),
      }),
    } as unknown as Database;
    expect(await listBudgetStatuses(listDb, { limit: 10, scopeKind: 'agent', scopeId: 'agt_1' })).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(listWhereSql[0]).toContain('"budget_limits"."scope_kind" = $1');
    expect(listWhereSql[0]).toContain('"budget_limits"."scope_id" = $2');
  });

  test('WeKnora foundation repos: embedChannels, userEnvVars, updateChunkQuestions, listJobs kind filter, and moveDocumentsToBase guards', async () => {
    // 1. listEmbedChannels applies agentId and own_data AccessFilter
    const embSql: string[] = [];
    const embDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: (cond: SQL) => {
              embSql.push(dialect.sqlToQuery(cond).sql);
              return { orderBy: () => ({ limit: async () => [] }) };
            },
          }),
        }),
      }),
    } as unknown as Database;
    expect(
      await listEmbedChannels(embDb, {
        agentId: 'agt_1',
        access: { businessId: 'biz_1', scopes: ['own_data'] },
        limit: 10,
      }),
    ).toEqual({ items: [], nextCursor: null });
    expect(embSql[0]).toContain('"embed_channels"."agent_id" = $1');
    expect(embSql[0]).toContain('"embed_channels"."created_by" = $2');

    // 2. listUserEnvVars filters by userId and includes 'all' when scope is 'sandbox'
    const envSql: Array<{ sql: string; params: unknown[] }> = [];
    const envDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            envSql.push(dialect.sqlToQuery(cond));
            return { orderBy: async () => [] };
          },
        }),
      }),
    } as unknown as Database;
    expect(await listUserEnvVars(envDb, 'biz_1', 'sandbox')).toEqual([]);
    expect(envSql[0]!.sql).toContain('"user_env_vars"."user_id" = $1');
    expect(envSql[0]!.params).toEqual(['biz_1', 'sandbox', 'all']);

    // 3. updateChunkQuestions updates generatedQuestions on knowledge_chunks
    const updatedSets: Record<string, unknown>[] = [];
    const chkDb = {
      update: (table: unknown) => {
        expect(table).toBe(S.knowledgeChunks);
        return {
          set: (vals: Record<string, unknown>) => {
            updatedSets.push(vals);
            return {
              where: () => ({ returning: async () => [{ id: 'kchk_1', generatedQuestions: ['Q1?'] }] }),
            };
          },
        };
      },
    } as unknown as Database;
    const updatedChunk = await updateChunkQuestions(chkDb, 'kchk_1', ['Q1?']);
    expect(updatedChunk?.generatedQuestions).toEqual(['Q1?']);
    expect(updatedSets[0]?.generatedQuestions).toEqual(['Q1?']);

    // 4. listJobs filters by kind, status, and baseId
    const jobSql: Array<{ sql: string; params: unknown[] }> = [];
    const jobDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              leftJoin: () => ({
                where: (cond: SQL) => {
                  jobSql.push(dialect.sqlToQuery(cond));
                  return { orderBy: () => ({ limit: async () => [] }) };
                },
              }),
            }),
          }),
        }),
      }),
    } as unknown as Database;
    expect(await listJobs(jobDb, { baseId: 'kb_1', status: 'running', kind: 'question_generate', limit: 20 })).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(jobSql[0]!.sql).toContain('"knowledge_jobs"."type" = $3');
    expect(jobSql[0]!.params).toEqual(['kb_1', 'running', 'question_generate']);

    // 5. moveDocumentsToBase rejects same source/target base before opening tx, and locks target base + checks quota inside tx
    expect(() =>
      moveDocumentsToBase({} as Database, {
        sourceBaseId: 'kb_same',
        targetBaseId: 'kb_same',
        documentIds: ['kdoc_1'],
      }),
    ).toThrow(/不能与源知识库相同/);

    let lockedBaseInTx = false;
    let inTx = false;
    const quotaMoveDb: object = {
      select: () => {
        let table: unknown = null;
        let usedForUpdate = false;
        let usedGroupBy = false;
        const run = async (): Promise<Array<Record<string, unknown>>> => {
          if (table === S.knowledgeBases) {
            if (inTx && usedForUpdate) lockedBaseInTx = true;
            return [{ id: 'kb_target' }];
          }
          if (table === S.knowledgeDocuments) {
            return usedGroupBy ? [{ id: 'kb_target', used: 1 }] : [{ id: 'kdoc_1' }];
          }
          if (table === S.budgetLimits) {
            return [
              {
                scopeKind: 'knowledge_base',
                scopeId: 'kb_target',
                metric: 'documents',
                limitValue: '1',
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
          return await fn(quotaMoveDb as Database);
        } finally {
          inTx = false;
        }
      },
    };
    await expect(
      moveDocumentsToBase(quotaMoveDb as Database, {
        sourceBaseId: 'kb_src',
        targetBaseId: 'kb_target',
        documentIds: ['kdoc_1'],
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(lockedBaseInTx).toBe(true);
  });

  test('WeKnora Round 2 foundation repos: IM channels, metadata/spans, conversation pin/batch-delete, system settings, and atomic invite consume', async () => {
    // 1. BUSINESS_ID_COLUMNS tracks im_channels.created_by and invite_links.created_by
    expect(BUSINESS_ID_COLUMNS).toContain(S.imChannels.createdBy);
    expect(BUSINESS_ID_COLUMNS).toContain(S.inviteLinks.createdBy);

    // 2. listImChannels filters by agentId, platform, and AccessFilter
    const imcSql: Array<{ sql: string; params: unknown[] }> = [];
    const imcDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: (cond: SQL) => {
              imcSql.push(dialect.sqlToQuery(cond));
              return { orderBy: () => ({ limit: async () => [] }) };
            },
          }),
        }),
      }),
    } as unknown as Database;
    expect(
      await listImChannels(imcDb, {
        agentId: 'agt_1',
        platform: 'feishu',
        access: { businessId: 'biz_1', scopes: ['own_data'] },
        limit: 10,
      }),
    ).toEqual({ items: [], nextCursor: null });
    expect(imcSql[0]!.sql).toContain('"im_channels"."platform" = $2');
    expect(imcSql[0]!.sql).toContain('"im_channels"."created_by" = $3');
    expect(imcSql[0]!.params).toEqual(['agt_1', 'feishu', 'biz_1']);

    // 3. updateDocumentCustomMetadata & updateJobSpans
    const docSets: Record<string, unknown>[] = [];
    const metaDb = {
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          docSets.push(vals);
          return { where: () => ({ returning: async () => [{ id: 'kdoc_1', customMetadata: vals.customMetadata }] }) };
        },
      }),
    } as unknown as Database;
    expect(await updateDocumentCustomMetadata(metaDb, 'kdoc_1', { owner: 'ops' })).toMatchObject({
      customMetadata: { owner: 'ops' },
    });

    const spanSets: Record<string, unknown>[] = [];
    const spanDb = {
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          spanSets.push(vals);
          return { where: () => ({ returning: async () => [{ id: 'kjob_1', spans: vals.spans }] }) };
        },
      }),
    } as unknown as Database;
    const sampleSpans = [
      {
        stage: 'embed',
        status: 'completed' as const,
        startedAt: '2026-12-19T00:00:00.000Z',
        finishedAt: '2026-12-19T00:00:01.000Z',
        durationMs: 1000,
      },
    ];
    expect(await updateJobSpans(spanDb, 'kjob_1', sampleSpans)).toMatchObject({ spans: sampleSpans });
    expect(spanSets[0]?.spans).toEqual(sampleSpans);

    // 4. listDocuments supports metadataKey + metadataValue filtering
    const docListSql: string[] = [];
    const docListDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            docListSql.push(dialect.sqlToQuery(cond).sql);
            return { orderBy: () => ({ limit: async () => [] }) };
          },
        }),
      }),
    } as unknown as Database;
    await listDocuments(docListDb, { baseId: 'kb_1', metadataKey: 'dept', metadataValue: 'eng', limit: 20 });
    expect(docListSql[0]).toContain('"knowledge_documents"."custom_metadata" @>');

    // 5. setConversationPinned & batchDeleteConversations (empty short-circuit)
    const pinSets: Record<string, unknown>[] = [];
    const pinDb = {
      update: () => ({
        set: (vals: Record<string, unknown>) => {
          pinSets.push(vals);
          return { where: () => ({ returning: async () => [{ id: 'conv_1', pinnedAt: vals.pinnedAt }] }) };
        },
      }),
    } as unknown as Database;
    const now = new Date('2026-12-19T00:00:00.000Z');
    expect(await setConversationPinned(pinDb, 'conv_1', now)).toMatchObject({ id: 'conv_1', pinnedAt: now });
    expect(await batchDeleteConversations({} as Database, [], { businessId: 'biz_1', scopes: ['own_data'] })).toEqual({
      deletedCount: 0,
      deletedIds: [],
    });

    // 6. getSystemSettings returns defaults when singleton row is absent
    const emptyPsDb = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    } as unknown as Database;
    expect(await getSystemSettings(emptyPsDb)).toEqual({
      defaultChatModel: null,
      defaultSummaryModel: null,
      defaultVisionModel: null,
      inviteRegisterEnabled: false,
      defaultRetrievalSettings: null,
      updatedAt: null,
      updatedBy: null,
    });

    // 7. consumeInviteAtomic builds single atomic UPDATE with revoked/expiry/max_uses guards
    const invSql: Array<{ sql: string; params: unknown[] }> = [];
    const invDb = {
      update: (table: unknown) => {
        expect(table).toBe(S.inviteLinks);
        return {
          set: () => ({
            where: (cond: SQL) => {
              invSql.push(dialect.sqlToQuery(cond));
              return { returning: async () => [{ id: 'inv_1', code: 'CODE1', usedCount: 1 }] };
            },
          }),
        };
      },
    } as unknown as Database;
    expect(await consumeInviteAtomic(invDb, 'CODE1')).toMatchObject({ id: 'inv_1', usedCount: 1 });
    expect(invSql[0]!.sql).toContain('"invite_links"."revoked_at" is null');
    expect(invSql[0]!.sql).toContain('"invite_links"."used_count" < "invite_links"."max_uses"');
    expect(invSql[0]!.params).toEqual(['CODE1']);
  });

  test('Round 3 Wave 7 KB foundation DB helpers: batch stats, chunk counts, parentContent, and image filtering/sorting', async () => {
    // 1. getBaseListStats: empty short-circuit + single grouped SQL query
    expect(await getBaseListStats({} as Database, [])).toEqual(new Map());
    const statsSql: Array<{ sql: string; params: unknown[] }> = [];
    const statsDb = {
      execute: async (q: SQL) => {
        statsSql.push(dialect.sqlToQuery(q));
        return [{ id: 'kb_1', documentCount: 12, faqCount: 3, wikiPageCount: 4, activeJobCount: 2 }];
      },
    } as unknown as Database;
    const statsMap = await getBaseListStats(statsDb, ['kb_1', 'kb_2', 'kb_1']);
    expect(statsSql).toHaveLength(1);
    expect(statsSql[0]!.sql).toContain('knowledge_documents');
    expect(statsSql[0]!.sql).toContain('knowledge_wiki_pages');
    expect(statsSql[0]!.sql).toContain("status in ('queued', 'running')");
    expect(statsMap.get('kb_1')).toEqual({ documentCount: 12, faqCount: 3, wikiPageCount: 4, activeJobCount: 2 });
    expect(statsMap.get('kb_2')).toEqual({ documentCount: 0, faqCount: 0, wikiPageCount: 0, activeJobCount: 0 });

    // 2. getDocumentChunkCounts: empty short-circuit + single grouped leaf count query
    expect(await getDocumentChunkCounts({} as Database, [])).toEqual(new Map());
    const countSql: Array<{ sql: string; params: unknown[] }> = [];
    const countDb = {
      select: () => ({
        from: () => ({
          where: (cond: SQL) => {
            countSql.push(dialect.sqlToQuery(cond));
            return {
              groupBy: async () => [{ versionId: 'kdv_1', count: 7 }],
            };
          },
        }),
      }),
    } as unknown as Database;
    const counts = await getDocumentChunkCounts(countDb, ['kdv_1', 'kdv_2']);
    expect(countSql).toHaveLength(1);
    expect(countSql[0]!.sql).toContain('"knowledge_chunks"."index_role" =');
    expect(countSql[0]!.params).toContain('leaf');
    expect(counts.get('kdv_1')).toBe(7);
    expect(counts.get('kdv_2')).toBe(0);

    // 3. getParentContentsByOrdinal & listChunkSummaries includeParentContent
    expect(await getParentContentsByOrdinal({} as Database, 'kdv_1', [])).toEqual(new Map());
    let summaryQueries = 0;
    const chunkDb = {
      select: (cols: Record<string, unknown>) => ({
        from: () => ({
          where: () => {
            summaryQueries++;
            if ('ordinal' in cols && 'content' in cols && Object.keys(cols).length === 2) {
              return Promise.resolve([{ ordinal: 0, content: 'Full parent section text' }]);
            }
            return {
              orderBy: () => ({
                limit: async () => [
                  {
                    id: 'kchk_0',
                    ordinal: 0,
                    parentOrdinal: null,
                    indexRole: 'parent',
                    content: 'Full parent section text',
                  },
                  { id: 'kchk_1', ordinal: 1, parentOrdinal: 0, indexRole: 'leaf', content: 'Child 1' },
                ],
              }),
            };
          },
        }),
      }),
    } as unknown as Database;
    const plainPage = await listChunkSummaries(chunkDb, 'kdv_1', { limit: 10 });
    expect(summaryQueries).toBe(1);
    expect(plainPage?.items[1]?.parentContent).toBeUndefined();

    const enrichedPage = await listChunkSummaries(chunkDb, 'kdv_1', { limit: 10, includeParentContent: true });
    expect(summaryQueries).toBe(3);
    expect(enrichedPage?.items[0]?.parentContent).toBeNull();
    expect(enrichedPage?.items[1]?.parentContent).toBe('Full parent section text');

    // 4. listImageAssets: documentId filter, document sort, and sort-bound keyset cursor validation
    const imgQueries: Array<{ sql: string; params: unknown[] }> = [];
    const imgDb = {
      execute: async (q: SQL) => {
        imgQueries.push(dialect.sqlToQuery(q));
        return [
          {
            is_anchor: false,
            documentId: 'kdoc_1',
            documentTitle: 'Alpha',
            versionId: 'kdv_1',
            name: 'img1.png',
            mimeType: 'image/png',
            page: '1',
            caption: 'cap',
            ocrText: null,
            updated_at: '2026-12-19T00:00:00.000Z',
            updated_at_cursor: '2026-12-19T00:00:00.000000Z',
          },
          {
            is_anchor: false,
            documentId: 'kdoc_2',
            documentTitle: 'Beta',
            versionId: 'kdv_2',
            name: 'img2.png',
            mimeType: 'image/png',
            page: '2',
            caption: null,
            ocrText: 'ocr',
            updated_at: '2026-12-18T00:00:00.000Z',
            updated_at_cursor: '2026-12-18T00:00:00.000000Z',
          },
        ];
      },
    } as unknown as Database;

    const docSorted = await listImageAssets(imgDb, 'kb_1', { documentId: 'kdoc_1', sort: 'document', limit: 1 });
    expect(imgQueries[0]!.sql).toContain('and d.id =');
    expect(imgQueries[0]!.sql).toContain('order by x."documentTitle" asc, x."documentId" asc, x.name asc');
    expect(imgQueries[0]!.params).toContain('kdoc_1');
    expect(docSorted?.items).toHaveLength(1);
    expect(docSorted?.nextCursor).toBeTruthy();

    // Passing a 'document' sort cursor to 'newest' sort must be rejected (null) without querying DB
    const beforeReject = imgQueries.length;
    expect(await listImageAssets(imgDb, 'kb_1', { sort: 'newest', cursor: docSorted!.nextCursor! })).toBeNull();
    expect(imgQueries.length).toBe(beforeReject);
  });
});

describe('client isoDateParams fast path', () => {
  test('returns the original array reference when no Date values are present', () => {
    const plain = ['a', 1, null, true, { k: 'v' }];
    expect(isoDateParams(plain)).toBe(plain);
    expect(isoDateParams(undefined)).toBeUndefined();
    const record = { a: 1 };
    expect(isoDateParams(record)).toBe(record);
  });

  test('converts Date elements to ISO strings without mutating the input array', () => {
    const dt = new Date('2026-12-25T00:00:00.000Z');
    const mixed = ['a', dt, 42];
    const out = isoDateParams(mixed);
    expect(out).not.toBe(mixed);
    expect(out).toEqual(['a', '2026-12-25T00:00:00.000Z', 42]);
    expect(mixed[1]).toBe(dt);
  });
});
