import { AppError, fail } from '@agentport/core';
import type {
  ApiToolInput,
  ResolvedRuntimeEnvironment,
  ResourceAccessFilter,
} from '@agentport/shared';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import { apiTools, servers } from '../schema.js';
import { resourceScopeWhere } from './access.js';
import {
  countWhere,
  defined,
  deleteById,
  deleteWhere,
  getById,
  getOneWhere,
  insertNew,
  lockWhere,
  pickOne,
  pickVal,
  touchUpdatedAt,
  updateById,
  updateOne,
  updateWithStaleCheck,
} from './crud.js';
import { keysetQueryPage } from './pagination.js';

export type ServerRow = typeof servers.$inferSelect;
export type ApiToolRow = typeof apiTools.$inferSelect;

interface ServerWrite {
  name: string;
  kind: 'stdio' | 'http' | 'generated';
  description: string;
  config: Record<string, unknown>;
  secretsEncrypted: string | null;
}

export interface ApiToolPatch {
  name?: string;
  description?: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null;
  paramsIn?: 'query' | 'body';
  enabled?: boolean;
  approvalMode?: 'allow' | 'ask' | 'deny';
}

export const listServerPage = (
  db: Database,
  options: {
    access?: ResourceAccessFilter | undefined;
    cursor?: string | undefined;
    limit: number;
  },
) =>
  keysetQueryPage(db, {
    table: servers,
    cursor: options.cursor,
    limit: options.limit,
    direction: 'asc',
    where: [
      defined(options.access, (access) =>
        resourceScopeWhere(access, servers.id, servers.ownerBusinessId),
      ),
      ne(servers.kind, 'knowledge'),
    ],
  });

export async function recordTestResult(
  db: Database,
  id: string,
  ok: boolean,
  toolCount: number | null,
  runtimeEnvironment: ResolvedRuntimeEnvironment | null,
) {
  await db
    .update(servers)
    .set({
      lastTestedAt: new Date(),
      lastTestOk: ok,
      lastToolCount: toolCount,
      lastTestRuntimeEnvironment: runtimeEnvironment,
    })
    .where(eq(servers.id, id));
}

export const getServer = (db: DbHandle, id: string) => getById(db, servers, id);
export const getServerAccessRow = (db: DbHandle, id: string) =>
  pickOne(
    db,
    servers,
    { id: servers.id, ownerBusinessId: servers.ownerBusinessId },
    eq(servers.id, id),
  );
export const lockServer = (tx: Transaction, id: string) =>
  lockWhere(tx, servers, eq(servers.id, id));
export const createServer = (db: DbHandle, input: ServerWrite, ownerBusinessId: string | null) =>
  insertNew(db, servers, 'server', { ...input, ownerBusinessId });

export function createServers(db: DbHandle, inputs: ServerWrite[], ownerBusinessId: string | null) {
  if (inputs.length === 0) return Promise.resolve([]);
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ name: servers.name })
      .from(servers)
      .where(
        inArray(
          servers.name,
          inputs.map((i) => i.name),
        ),
      );
    if (existing.length > 0) fail('CONFLICT', '已有同名连接器，未导入任何配置');
    return tx
      .insert(servers)
      .values(inputs.map((item) => ({ id: newId('server'), ...item, ownerBusinessId })))
      .returning();
  });
}

export const updateServer = (
  db: DbHandle,
  id: string,
  patch: Partial<ServerWrite>,
  expectedUpdatedAt?: Date,
) =>
  updateWithStaleCheck(db, servers, { where: eq(servers.id, id), set: patch, expectedUpdatedAt });

export const deleteServer = (db: Database, id: string) => deleteById(db, servers, id);

export type ManagedServerKind = 'knowledge' | 'data_domain';
const MANAGED_SERVER_META: Record<
  ManagedServerKind,
  { prefix: string; configKey: string; conflictLabel: string }
> = {
  knowledge: { prefix: 'kb-', configKey: 'knowledgeBaseId', conflictLabel: '知识库标识' },
  data_domain: { prefix: 'dd-', configKey: 'dataDomainId', conflictLabel: '数据域标识' },
};

function managedServerTargetWhere(target: {
  kind: ManagedServerKind;
  resourceId: string;
  serverId?: string | undefined;
}) {
  if (target.serverId !== undefined)
    return and(eq(servers.id, target.serverId), eq(servers.kind, target.kind));
  const key = MANAGED_SERVER_META[target.kind].configKey;
  return and(eq(servers.kind, target.kind), sql`${servers.config}->>${key} = ${target.resourceId}`);
}

async function assertManagedServerNameFree(
  tx: Transaction,
  name: string,
  conflictLabel: string,
  excludeId?: string,
) {
  const clashId = await pickVal(tx, servers, servers.id, eq(servers.name, name));
  if (clashId !== null && clashId !== excludeId)
    throw new AppError('CONFLICT', `连接器名称 ${name} 已被占用，请更换${conflictLabel}`);
}

export async function upsertManagedServer(
  tx: Transaction,
  input: {
    kind: ManagedServerKind;
    resourceId: string;
    slug: string;
    ownerBusinessId: string | null;
    serverId?: string | undefined;
  },
) {
  const meta = MANAGED_SERVER_META[input.kind];
  const name = `${meta.prefix}${input.slug}`;
  const config = { [meta.configKey]: input.resourceId };
  const existing = await lockWhere(tx, servers, managedServerTargetWhere(input));
  if (existing) {
    if (existing.name !== name)
      await assertManagedServerNameFree(tx, name, meta.conflictLabel, existing.id);
    if (
      existing.name === name &&
      existing.config[meta.configKey] === input.resourceId &&
      existing.ownerBusinessId === input.ownerBusinessId
    )
      return existing;
    return (
      (await updateById(tx, servers, existing.id, {
        name,
        config,
        ownerBusinessId: input.ownerBusinessId,
        updatedAt: touchUpdatedAt(servers.updatedAt),
      })) ?? existing
    );
  }
  await assertManagedServerNameFree(tx, name, meta.conflictLabel);
  return insertNew(tx, servers, 'server', {
    id: input.serverId ?? newId('server'),
    name,
    kind: input.kind,
    config,
    secretsEncrypted: null,
    ownerBusinessId: input.ownerBusinessId,
  } as typeof servers.$inferInsert);
}

export const deleteManagedServer = (
  tx: Transaction,
  target: { kind: ManagedServerKind; resourceId: string; serverId?: string | undefined },
) => deleteWhere(tx, servers, managedServerTargetWhere(target));

export const countApiTools = (db: Database, serverId: string) =>
  countWhere(db, apiTools, eq(apiTools.serverId, serverId));

export const listApiTools = (db: Database, serverId: string) =>
  db
    .select()
    .from(apiTools)
    .where(eq(apiTools.serverId, serverId))
    .orderBy(asc(apiTools.createdAt), asc(apiTools.id));

export const listEnabledGeneratedToolNames = (db: Database, serverIds: string[]) =>
  db
    .select({ serverId: apiTools.serverId, toolName: apiTools.name })
    .from(apiTools)
    .innerJoin(servers, eq(servers.id, apiTools.serverId))
    .where(
      and(
        inArray(apiTools.serverId, serverIds),
        eq(servers.kind, 'generated'),
        eq(apiTools.enabled, true),
      ),
    );

export const getApiToolByName = (db: DbHandle, serverId: string, toolName: string) =>
  getOneWhere(db, apiTools, and(eq(apiTools.serverId, serverId), eq(apiTools.name, toolName)));

export const getApiTool = (db: DbHandle, id: string) => getById(db, apiTools, id);

export const createApiTool = (
  db: DbHandle,
  input: {
    serverId: string;
    name: string;
    description: string;
    method: string;
    pathTemplate: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: Record<string, unknown> | null;
    paramsIn: 'query' | 'body';
    approvalMode: 'allow' | 'ask' | 'deny';
  },
) => insertNew(db, apiTools, 'tool', input);

export function createApiTools(db: Database, serverId: string, inputs: ApiToolInput[]) {
  if (inputs.length === 0) return Promise.resolve([]);
  return db.transaction((tx) =>
    tx
      .insert(apiTools)
      .values(inputs.map((input) => ({ id: newId('tool'), serverId, ...input })))
      .returning(),
  );
}

export const updateApiTool = (
  db: Database,
  serverId: string,
  toolId: string,
  patch: ApiToolPatch,
) => updateOne(db, apiTools, and(eq(apiTools.id, toolId), eq(apiTools.serverId, serverId)), patch);

export const deleteApiTool = (db: Database, serverId: string, toolId: string) =>
  deleteWhere(db, apiTools, and(eq(apiTools.id, toolId), eq(apiTools.serverId, serverId)));
