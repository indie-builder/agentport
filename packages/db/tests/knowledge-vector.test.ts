import { describe, expect, test } from 'bun:test';

import { KNOWLEDGE_EMBEDDING_DIMENSIONS } from '@agentport/shared';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { DbHandle, Transaction } from '../src/client.js';
import { patchChunkEmbeddings } from '../src/repo/knowledge-chunks.js';
import { syncCurrentVersionChunksTx } from '../src/repo/knowledge-versions.js';
import * as S from '../src/schema.js';

const dialect = new PgDialect();

describe('knowledge_chunks pgvector halfvec & isCurrentVersion', () => {
  test('schema uses halfvec(1024) and boolean is_current_version defaulting to true', () => {
    const { embedding, isCurrentVersion } = S.knowledgeChunks;
    expect(embedding.getSQLType()).toBe(`halfvec(${KNOWLEDGE_EMBEDDING_DIMENSIONS})`);
    expect(isCurrentVersion.name).toBe('is_current_version');
    expect(isCurrentVersion.notNull).toBe(true);
    expect(isCurrentVersion.default).toBe(true);
  });

  test('syncCurrentVersionChunksTx clears stale versions and activates target version chunks', async () => {
    const updates: Array<{ set: Record<string, unknown>; sql: string; params: unknown[] }> = [];
    const tx = {
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async (cond: SQL) => {
            const compiled = dialect.sqlToQuery(cond);
            updates.push({ set: values, sql: compiled.sql, params: compiled.params });
          },
        }),
      }),
    } as unknown as Transaction;

    await syncCurrentVersionChunksTx(tx, 'kdoc_1', 'kver_2');

    expect(updates).toHaveLength(2);
    expect(updates[0]?.set).toEqual({ isCurrentVersion: false });
    expect(updates[0]?.sql).toContain('"knowledge_chunks"."version_id" <> $2');
    expect(updates[0]?.params).toEqual(['kdoc_1', 'kver_2', true]);

    expect(updates[1]?.set).toEqual({ isCurrentVersion: true });
    expect(updates[1]?.sql).toContain('"knowledge_chunks"."version_id" = $2');
    expect(updates[1]?.params).toEqual(['kdoc_1', 'kver_2', false]);
  });

  test('patchChunkEmbeddings casts values to halfvec(1024)', async () => {
    const executed: string[] = [];
    const db = {
      execute: async (query: SQL) => {
        executed.push(dialect.sqlToQuery(query).sql);
        return [];
      },
    } as unknown as DbHandle;

    await patchChunkEmbeddings(db, [{ id: 'kchk_1', embedding: [0.25, -0.5] }]);

    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain(`::halfvec(${KNOWLEDGE_EMBEDDING_DIMENSIONS})`);
    expect(executed[0]).not.toContain('::vector');
  });
});
