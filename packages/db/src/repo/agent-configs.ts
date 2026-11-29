import { AppError, fail } from '@agentport/core';
import type { Agent, AgentDefinition } from '@agentport/shared';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import * as c from './crud.js';
import { isPgConstraint } from './pg-errors.js';

export const rules = {
  listRules: (db: DbHandle, agentId: string) =>
    c.listWhere(db, s.agentRules, eq(s.agentRules.agentId, agentId), asc(s.agentRules.slug)),
  upsertRule: async (
    db: DbHandle,
    agentId: string,
    input: { slug: string; content: string; globs: string },
  ) =>
    c.insertOne(
      await db
        .insert(s.agentRules)
        .values({ id: newId('rule'), agentId, ...input })
        .onConflictDoUpdate({
          target: [s.agentRules.agentId, s.agentRules.slug],
          set: { content: input.content, globs: input.globs, updatedAt: new Date() },
        })
        .returning(),
      'rule upsert',
    ),
  deleteRule: (db: DbHandle, agentId: string, slug: string) =>
    c.deleteWhere(
      db,
      s.agentRules,
      and(eq(s.agentRules.agentId, agentId), eq(s.agentRules.slug, slug)),
    ),
};

export const hooks = {
  listHookFiles: (db: DbHandle, agentId: string) =>
    c.listWhere(
      db,
      s.agentHookFiles,
      eq(s.agentHookFiles.agentId, agentId),
      asc(s.agentHookFiles.path),
      asc(s.agentHookFiles.id),
    ),
  upsertHookFile: async (
    db: DbHandle,
    agentId: string,
    input: { path: string; content: string; executable: boolean },
  ) =>
    c.insertOne(
      await db
        .insert(s.agentHookFiles)
        .values({ id: newId('agentHookFile'), agentId, ...input })
        .onConflictDoUpdate({
          target: [s.agentHookFiles.agentId, s.agentHookFiles.path],
          set: { content: input.content, executable: input.executable, updatedAt: new Date() },
        })
        .returning(),
      'hook file upsert',
    ),
  deleteHookFile: (db: DbHandle, agentId: string, path: string) =>
    c.deleteWhere(
      db,
      s.agentHookFiles,
      and(eq(s.agentHookFiles.agentId, agentId), eq(s.agentHookFiles.path, path)),
    ),
  updateHooksSettings: (
    db: DbHandle,
    agentId: string,
    settings: { enabled: boolean; config: Record<string, unknown> | null },
  ) =>
    c.updateAny(db, s.agents, eq(s.agents.id, agentId), {
      hooksEnabled: settings.enabled,
      hooksConfig: settings.config,
      updatedAt: new Date(),
    }),
};

export const outputStyles = {
  listOutputStyles: (db: Database, agentId: string) =>
    c.listWhere(
      db,
      s.agentOutputStyles,
      eq(s.agentOutputStyles.agentId, agentId),
      asc(s.agentOutputStyles.slug),
    ),
  upsertOutputStyle: (
    db: DbHandle,
    agentId: string,
    input: { slug: string; description: string; keepCodingInstructions: boolean; body: string },
  ) =>
    db.transaction(async (tx) => {
      await tx
        .select({ id: s.agents.id })
        .from(s.agents)
        .where(eq(s.agents.id, agentId))
        .for('no key update');
      await tx
        .update(s.agentOutputStyles)
        .set({ isSelected: false })
        .where(eq(s.agentOutputStyles.agentId, agentId));
      return c.insertOne(
        await tx
          .insert(s.agentOutputStyles)
          .values({ id: newId('outputStyle'), agentId, ...input, isSelected: true })
          .onConflictDoUpdate({
            target: [s.agentOutputStyles.agentId, s.agentOutputStyles.slug],
            set: { ...input, isSelected: true, updatedAt: new Date() },
          })
          .returning(),
        'output style upsert',
      );
    }),
  unselectOutputStyle: (db: DbHandle, agentId: string, slug: string) =>
    c.updateAny(
      db,
      s.agentOutputStyles,
      and(eq(s.agentOutputStyles.agentId, agentId), eq(s.agentOutputStyles.slug, slug)),
      { isSelected: false, updatedAt: new Date() },
    ),
  deleteOutputStyle: (db: DbHandle, agentId: string, slug: string) =>
    c.deleteWhere(
      db,
      s.agentOutputStyles,
      and(eq(s.agentOutputStyles.agentId, agentId), eq(s.agentOutputStyles.slug, slug)),
    ),
};

export async function listAgentIdsWithWorkflows(db: DbHandle, agentIds: string[]) {
  if (agentIds.length === 0) return new Set<string>();
  const rows = await db
    .selectDistinct({ agentId: s.agentWorkflows.agentId })
    .from(s.agentWorkflows)
    .where(inArray(s.agentWorkflows.agentId, agentIds));
  return new Set(rows.map((row) => row.agentId));
}

export const workflows = {
  listWorkflows: (db: Database, agentId: string) =>
    c.listWhere(
      db,
      s.agentWorkflows,
      eq(s.agentWorkflows.agentId, agentId),
      asc(s.agentWorkflows.slug),
    ),
  listAgentIdsWithWorkflows,
  getWorkflow: (db: DbHandle, agentId: string, id: string) =>
    c.getOneWhere(
      db,
      s.agentWorkflows,
      and(eq(s.agentWorkflows.agentId, agentId), eq(s.agentWorkflows.id, id)),
    ),
  createWorkflow: (
    db: DbHandle,
    agentId: string,
    input: { slug: string; name: string; description: string; content: string },
  ) => c.insertNew(db, s.agentWorkflows, 'agentWorkflow', { agentId, ...input }),
  updateWorkflow: (
    db: DbHandle,
    agentId: string,
    id: string,
    patch: Partial<{ slug: string; name: string; description: string; content: string }>,
    expectedUpdatedAt?: Date,
  ) =>
    c.updateWithStaleCheck(db, s.agentWorkflows, {
      where: and(eq(s.agentWorkflows.agentId, agentId), eq(s.agentWorkflows.id, id)),
      set: patch,
      expectedUpdatedAt,
      staleMessage: '工作流已被修改，请刷新后重试',
    }),
  deleteWorkflow: (db: DbHandle, agentId: string, id: string) =>
    c.deleteWhere(
      db,
      s.agentWorkflows,
      and(eq(s.agentWorkflows.agentId, agentId), eq(s.agentWorkflows.id, id)),
    ),
};

export async function insertAgentVersion(
  tx: Transaction,
  agentId: string,
  snapshot: Agent,
  definition: AgentDefinition | null = null,
  note: string | null = null,
) {
  return c.insertOne(
    await tx
      .insert(s.agentVersions)
      .values({
        id: newId('agentVersion'),
        agentId,
        version: sql`(select coalesce(max(${s.agentVersions.version}), 0) + 1 from ${s.agentVersions} where ${s.agentVersions.agentId} = ${agentId})`,
        snapshot,
        definition,
        note,
      })
      .returning({ version: s.agentVersions.version }),
    'agent version',
  ).version;
}

const isVersionConflict = (err: unknown) =>
  isPgConstraint(err, ['23505'], 'agent_versions_agent_version_idx');

export async function retryOnVersionConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!isVersionConflict(err)) throw err;
    try {
      return await run();
    } catch (retryErr) {
      if (!isVersionConflict(retryErr)) throw retryErr;
      throw new AppError('CONFLICT', 'agent version conflict, retry later', { retryable: true });
    }
  }
}

async function listAgentVersions(db: Database, agentId: string) {
  const rows = await db
    .select({
      id: s.agentVersions.id,
      version: s.agentVersions.version,
      note: s.agentVersions.note,
      createdAt: s.agentVersions.createdAt,
    })
    .from(s.agentVersions)
    .where(eq(s.agentVersions.agentId, agentId))
    .orderBy(desc(s.agentVersions.version));
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

export const latestAgentVersion = (db: DbHandle, agentId: string) =>
  c.pickVal(
    db,
    s.agentVersions,
    sql<number | null>`max(${s.agentVersions.version})` as never,
    eq(s.agentVersions.agentId, agentId),
  );

export const getAgentVersion = (db: DbHandle, agentId: string, version: number) =>
  c.getOneWhere(
    db,
    s.agentVersions,
    and(eq(s.agentVersions.agentId, agentId), eq(s.agentVersions.version, version)),
  );

export const recordPublishedVersion = (tx: Transaction, agentId: string, version: number) =>
  c.updateById(tx, s.agents, agentId, { publishedVersion: version, publishedAt: new Date() });

export const publishEnabledVersion = (tx: Transaction, agentId: string, version: number | null) => {
  const now = new Date();
  return c.updateById(tx, s.agents, agentId, {
    publishedVersion: version,
    publishedAt: now,
    enabled: true,
    updatedAt: now,
  });
};

export async function assertDefinitionResources(
  db: DbHandle | Transaction,
  definition: AgentDefinition,
) {
  if (definition.agent.parentId !== null || definition.resources.subAgents.length === 0) return;
  const children = await Promise.all(
    definition.resources.subAgents.map(async ({ id, name, publishedVersion }) => {
      if (publishedVersion === null)
        fail('INVALID_INPUT', `子智能体「${name}」尚未发布，无法固定版本；请先发布子智能体`);
      const version = await getAgentVersion(db, id, publishedVersion);
      if (!version)
        fail('INVALID_INPUT', `子智能体「${name}」的发布版本不存在；请重新发布子智能体`);
      return version.definition;
    }),
  );
  const resources = [definition, ...children.filter((item) => item !== null)].map(
    (item) => item.resources,
  );
  const serverMap = new Map<string, AgentDefinition['resources']['servers'][number]>();
  const serverNames = new Map<string, string>();
  for (const srv of resources.flatMap((item) => item.servers)) {
    const snap = (x: typeof srv) => ({
      name: x.name,
      kind: x.kind,
      config: x.config,
      secretsEncrypted: x.secretsEncrypted,
      tools: [...(x.tools ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
    });
    const nameOwner = serverNames.get(srv.name);
    if (nameOwner !== undefined && nameOwner !== srv.id)
      fail(
        'INVALID_INPUT',
        `父子专家共享的 MCP Server 名称「${srv.name}」对应不同资源；请重新命名或重新发布相关专家后再发布`,
      );
    serverNames.set(srv.name, srv.id);
    const prev = serverMap.get(srv.id);
    if (prev && !Bun.deepEquals(snap(prev), snap(srv), true))
      fail(
        'INVALID_INPUT',
        `父子专家共享的 MCP Server「${srv.name}」快照内容不一致；请重新发布相关专家后再发布`,
      );
    serverMap.set(srv.id, srv);
  }
  const skillMap = new Map<string, AgentDefinition['resources']['skills'][number]>();
  for (const sk of resources.flatMap((item) => item.skills)) {
    const snap = (x: typeof sk) => ({
      name: x.name,
      description: x.description,
      body: x.body,
      license: x.license,
      compatibility: x.compatibility,
      metadata: x.metadata,
      files: x.files
        .map(({ path, content }) => ({ path, content }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    });
    const prev = skillMap.get(sk.slug);
    if (prev && !Bun.deepEquals(snap(prev), snap(sk), true))
      fail(
        'INVALID_INPUT',
        `父子专家共享的技能「${sk.slug}」内容不一致；请重新发布相关专家后再发布`,
      );
    skillMap.set(sk.slug, sk);
  }
}

export const agentVersions = {
  insertAgentVersion,
  retryOnVersionConflict,
  listAgentVersions,
  latestAgentVersion,
  getAgentVersion,
  recordPublishedVersion,
  publishEnabledVersion,
  assertDefinitionResources,
};
