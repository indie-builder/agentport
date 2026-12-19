import { agentsContract } from '@agentport/contract/agents';
import { fail, notFound, parseAgentMd } from '@agentport/core';
import { repo as allRepo, schema, type Transaction } from '@agentport/db';
import * as S from '@agentport/shared';
import { and, eq } from 'drizzle-orm';

import { accessFilter, agentAccess, authorize, authorizeObject, requireUser } from '../../http/access.js';
import { auditedMutation } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { OBJECT_MISSING_MESSAGE, rethrowConflict } from '../../http/errors.js';
import { withIdempotency } from '../../http/idempotency.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { invalidCursor, requireCursorPage } from '../../http/pagination.js';
import { readMemoryTarget, withMemoryTargetLock, writeMemoryTargetLocked } from '../memory/changes.js';
import { listMemoryFiles, readMemoryFile } from '../memory/memory-files.js';
import { authorizeAgent, authorizedAgent, draftAuditedTx } from './access.js';
import * as U from './use-cases.js';
import { renderAgentWorkspace } from './workspace.js';
import { toAgentPatch, unsupportedAllowedTool } from './write.js';

const repo = allRepo.agents;
const invalid = (m: string) => fail('INVALID_INPUT', m);
const VERSION_MISSING = '该版本不存在，可能已被清理；请刷新版本列表';
const STYLE_MISSING = '该输出风格不存在，可能已被删除';
const SUB_AGENT_NESTED_ERROR = 'a sub-agent cannot have its own sub-agents';
const SUMMARY_KEYS =
  'id name description enabled isDefault createdBy ownerBusinessId slug role model uiFormat parentId visibility tags archivedAt deletedAt createdAt'.split(
    ' ',
  );
type SummaryOut = Omit<S.AgentSummary, 'archivedAt' | 'deletedAt' | 'createdAt' | 'lastUsedAt'> & {
  archivedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  lastUsedAt: Date | null;
};
const toSummary = (
  r: Record<string, unknown>,
  ex: { serverIds?: string[] | null; isFavorite?: boolean; lastUsedAt?: Date | null } = {},
) =>
  ({
    ...Object.fromEntries(SUMMARY_KEYS.map((k) => [k, r[k]])),
    isFavorite: ex.isFavorite ?? false,
    lastUsedAt: ex.lastUsedAt ?? null,
    ...(ex.serverIds == null ? {} : { serverIds: ex.serverIds }),
  }) as SummaryOut;
const toListSummary = (r: Awaited<ReturnType<typeof repo.listAgentReference>>['items'][number]) => toSummary(r, r);

const listingAccess = (c: Ctx) => {
  const { businessId, grants } = requireUser(c);
  const scopes = (p: string) => grants.filter((g) => g.permissionId === p).map((g) => g.scope);
  return {
    access: { businessId, scopes: scopes('agents.read') },
    configAccess: { businessId, scopes: scopes('agents.config.read') },
  };
};
const authBound = (
  c: Ctx,
  b: {
    serverIds?: readonly string[] | undefined;
    skillIds?: readonly string[] | undefined;
    pluginBindings?: ReadonlyArray<{ pluginId: string }> | undefined;
    runtimeEnvironmentId?: string | null | undefined;
  },
) =>
  U.authorizeBoundResources(c, {
    serverIds: b.serverIds,
    skillIds: b.skillIds,
    pluginIds: b.pluginBindings?.map((x) => x.pluginId),
    runtimeEnvironmentId: b.runtimeEnvironmentId,
  });

async function authSubAgents(c: Ctx, ids: string[]) {
  for (const id of ids) {
    const child = await repo.getAgent(c.db, id);
    if (child) await authorizeAgent(c, child, 'agents.bindings.manage');
  }
}
async function validateAgentFields(
  c: Ctx,
  o: {
    selfId: string | null;
    parentId: string | null;
    allowedTools: string[];
    subAgentIds?: string[] | undefined;
    runtimeEnvironmentId: string | null;
  },
) {
  const err =
    (await U.validateRuntimeEnvironment(c.db, o.runtimeEnvironmentId)) ??
    unsupportedAllowedTool(o.allowedTools) ??
    (o.subAgentIds?.length && o.parentId !== null ? SUB_AGENT_NESTED_ERROR : undefined) ??
    (o.subAgentIds ? await U.validateSubAgents(c.db, o.selfId, o.subAgentIds) : undefined);
  if (err) invalid(err);
  if (o.subAgentIds) await authSubAgents(c, o.subAgentIds);
}
async function validateDef(c: Ctx, cur: allRepo.agents.AgentRow, def: S.AgentDefinition) {
  await validateAgentFields(c, { ...def.agent, selfId: cur.id, parentId: cur.parentId });
  await repo.assertDefinitionResources(c.db, def);
}
const canReadCfg = async (c: Ctx, id: string) =>
  (await agentAccess(c, id)).permissionIds.includes('agents.config.read');
const detailOrSummary = async (c: Ctx, row: allRepo.agents.AgentRow, full: boolean) =>
  full
    ? { kind: 'detail' as const, agent: await U.agentDetail(c.db, row) }
    : { kind: 'summary' as const, agent: toSummary(row) };
const createFormatted = async (
  tx: Transaction,
  uid: string,
  { serverIds, skillIds, subAgentIds, pluginBindings, ...r }: S.AgentInput,
) =>
  repo.toAgent(
    await repo.createAgentTx(tx, U.toWrite(r, uid), serverIds, skillIds, subAgentIds, pluginBindings),
    serverIds,
    skillIds,
    subAgentIds,
    pluginBindings,
  );
const mutConflict = <T>(
  c: Ctx,
  action: string,
  target: (r: T) => string,
  input: unknown,
  run: (tx: Transaction) => Promise<T>,
  retry = false,
) => {
  const exec = () => auditedMutation(c, { domain: 'agent', action, target, input }, run);
  return (retry ? repo.retryOnVersionConflict(exec) : exec()).catch((err) =>
    rethrowConflict(err, U.agentConflict.unique, U.agentConflict.reference),
  );
};
const toggleArchive = async (c: Ctx, id: string, action: 'archived' | 'restored', fn: typeof repo.archiveAgent) => {
  const rowId = (await authorizedAgent(c, id, 'agents.delete')).id;
  const row = await auditedMutation(c, { domain: 'agent', action, target: (r: { id: string }) => r.id }, async (tx) =>
    requireFound(await fn(tx, rowId), 'agent'),
  );
  return toSummary(row);
};
const mutateStyle = async (c: Ctx, id: string, slug: string, action: string, fn: typeof repo.deleteOutputStyle) => {
  const a = await authorizedAgent(c, id, 'agents.styles.write');
  await draftAuditedTx(c, a.id, { domain: 'agent', action, target: a.id, input: { slug } }, async (tx) => {
    if (!(await fn(tx, a.id, slug))) return fail('NOT_FOUND', STYLE_MISSING);
    return true;
  });
};
const getRule = async (c: Ctx, agentId: string, slug: string) =>
  (
    await c.db
      .select()
      .from(schema.agentRules)
      .where(and(eq(schema.agentRules.agentId, agentId), eq(schema.agentRules.slug, slug)))
      .limit(1)
  )[0];

type MemTarget = Parameters<typeof withMemoryTargetLock>[1];
type MemExtra = (
  { manualContent: string | null } | { after: { content: string | null; globs: string; index: null } }
) & { beforeContent?: string | null };
async function withLockedMem<T>(
  c: Ctx,
  id: string,
  perm: S.PermissionId,
  makeTarget: (agentId: string) => MemTarget,
  fn: (
    agent: allRepo.agents.AgentRow,
    uid: string,
    target: MemTarget,
    write: (extra: MemExtra) => Promise<unknown>,
  ) => Promise<T>,
) {
  const [uid, agent] = [requireUser(c).businessId, await authorizedAgent(c, id, perm)];
  const target = makeTarget(agent.id);
  const write = (extra: MemExtra) =>
    writeMemoryTargetLocked(c.db, {
      workspacesDir: c.config.WORKSPACES_DIR,
      businessId: uid,
      target,
      logger: c.log,
      ...extra,
    });
  return { agent, result: await withMemoryTargetLock(c.client, target, uid, () => fn(agent, uid, target, write)) };
}

const os = routerFor(agentsContract);
export const agentsRouter = os.router({
  list: os.list.handler(async ({ context: c, input: { query: q } }) => {
    const anchor = q.cursor === undefined ? undefined : S.decodeCursor(q.cursor, 2);
    if (q.cursor !== undefined && (!anchor?.[1] || anchor.some((p) => p.includes('\0')))) return invalidCursor();
    const cur = anchor ? { cursor: anchor[1], cursorSort: anchor[0] } : {};
    const page = requireCursorPage(await repo.listAgents(c.db, { ...q, ...cur, ...listingAccess(c) }));
    return { items: page.items.map(toListSummary), nextCursor: page.nextCursor };
  }),
  reference: os.reference.handler(async ({ context: c }) => {
    const { access, configAccess } = listingAccess(c);
    const { items, truncated } = await repo.listAgentReference(c.db, access, configAccess);
    return { items: items.map(toListSummary), truncated };
  }),
  tags: os.tags.handler(async ({ context: c }) => ({
    items: await repo.listAgentTags(c.db, accessFilter(c, 'agents.read')),
  })),
  favorite: os.favorite.handler(async ({ context: c, input: { params, body } }) => ({
    favorite: await repo.setAgentFavorite(
      c.db,
      requireUser(c).businessId,
      (await authorizedAgent(c, params.id, 'agents.use')).id,
      body.favorite,
    ),
  })),
  archive: os.archive.handler(({ context: c, input: { params } }) =>
    toggleArchive(c, params.id, 'archived', repo.archiveAgent),
  ),
  restore: os.restore.handler(({ context: c, input: { params } }) =>
    toggleArchive(c, params.id, 'restored', repo.restoreAgent),
  ),
  create: os.create.handler(async ({ context: c, input: { body: b } }) => {
    const { businessId } = requireUser(c);
    await authorize(c, 'agents.create');
    await validateAgentFields(c, {
      selfId: null,
      parentId: null,
      allowedTools: b.allowedTools ?? [],
      subAgentIds: b.subAgentIds,
      runtimeEnvironmentId: b.runtimeEnvironmentId,
    });
    await authBound(c, b);
    return mutConflict(
      c,
      'created',
      (r: { id: string }) => r.id,
      b,
      (tx) => createFormatted(tx, businessId, b),
      true,
    );
  }),
  duplicate: os.duplicate.handler(async ({ context: c, input: { params, body } }) => {
    const { businessId } = requireUser(c);
    const src = await authorizedAgent(c, params.id, 'agents.clone');
    await authorize(c, 'agents.create');
    const [serverIds, skillIds, pBinds] = await Promise.all([
      repo.getAgentServerIds(c.db, src.id),
      repo.getAgentSkillIds(c.db, src.id),
      allRepo.servers.listAgentPluginBindingInputs(c.db, [src.id]),
    ]);
    await authBound(c, {
      serverIds,
      skillIds,
      pluginBindings: pBinds.get(src.id) ?? [],
      runtimeEnvironmentId: src.runtimeEnvironmentId,
    });
    const row = await repo
      .duplicateAgent(c.db, src.id, body, businessId)
      .then((r) => requireFound(r, 'agent'))
      .catch((err) => rethrowConflict(err, U.agentConflict.unique, U.agentConflict.reference));
    // duplicateAgent uses REPEATABLE READ; keep audit post-tx so MVCC snapshot never reads stale prevHash
    await U.auditAgent(c, 'duplicated', row.id, { sourceId: src.id });
    return row;
  }),
  importFile: os.importFile.handler(async ({ context: c, input: { body } }) => {
    const { businessId } = requireUser(c);
    await authorize(c, 'agents.create');
    const { agent: imp, warnings } = parseAgentMd(body.agentMd);
    await authSubAgents(c, imp.subAgentIds);
    await authBound(c, imp);
    return mutConflict(
      c,
      'imported',
      (r: { agent: { id: string } }) => r.agent.id,
      (r: { agent: { slug: string } }) => ({ slug: r.agent.slug }),
      async (tx) => ({
        agent: await createFormatted(tx, businessId, imp),
        warnings,
      }),
      true,
    );
  }),
  options: os.options.handler(({ context }) => U.loadAgentBindingOptions(context)),
  get: os.get.handler(async ({ context: c, input: { params } }) =>
    U.agentDetail(c.db, await authorizedAgent(c, params.id, 'agents.config.read')),
  ),
  budget: os.budget.handler(async ({ context: c, input: { params } }) =>
    allRepo.governance.getAgentBudgetStatus(c.db, (await authorizedAgent(c, params.id, 'agents.config.read')).id),
  ),
  access: os.access.handler(async ({ context: c, input: { params } }) => {
    const res = await agentAccess(c, requireFound(await repo.getAgent(c.db, params.id), 'agent').id);
    return res.permissionIds.includes('agents.read') ? res : notFound('agent');
  }),
  update: os.update.handler(async ({ context: c, input: { params, body: b } }) => {
    const toolErr = unsupportedAllowedTool(b.allowedTools ?? []);
    if (toolErr) return invalid(toolErr);
    const cur = requireFound(await repo.getAgent(c.db, params.id), 'agent');
    const acc = await agentAccess(c, cur.id);
    if (!acc.permissionIds.includes('agents.read')) return notFound('agent');
    const patch = toAgentPatch(b);
    const [upCfg, upBind] = [
      Object.keys(patch).some((k) => k !== 'enabled'),
      (b.serverIds ?? b.skillIds ?? b.pluginBindings ?? b.subAgentIds) !== undefined,
    ];
    if (!upCfg && !upBind && b.enabled === undefined) return invalid('请至少提供一个可修改字段');
    if (upCfg) await authorizeAgent(c, cur, 'agents.config.update');
    if (upBind) await authorizeAgent(c, cur, 'agents.bindings.manage');
    if (b.enabled !== undefined) await authorizeAgent(c, cur, 'agents.enable');
    if ((b.serverIds ?? b.skillIds ?? b.pluginBindings ?? b.runtimeEnvironmentId) !== undefined) await authBound(c, b);
    if (b.runtimeEnvironmentId !== undefined) {
      const e = await U.validateRuntimeEnvironment(c.db, b.runtimeEnvironmentId);
      if (e) return invalid(e);
    }
    if (b.slug !== undefined && b.slug !== cur.slug)
      return invalid('slug 是工作区目录名，创建后不能修改；需要新名称请另建智能体');
    if (b.subAgentIds !== undefined) {
      if (cur.parentId !== null && b.subAgentIds.length > 0) return invalid(SUB_AGENT_NESTED_ERROR);
      const e = await U.validateSubAgents(c.db, cur.id, b.subAgentIds);
      if (e) return invalid(e);
      await authSubAgents(c, b.subAgentIds);
    }
    if (cur.parentId !== null && (b.pluginBindings?.length ?? 0) > 0)
      return invalid(S.SUB_AGENT_PLUGIN_BINDING_MESSAGE);
    const expAt = b.expectedUpdatedAt === undefined ? undefined : new Date(b.expectedUpdatedAt);
    const row = await mutConflict(
      c,
      'updated',
      (r: { id: string }) => r.id,
      b,
      async (tx) =>
        requireFound(
          !upCfg && !upBind && b.enabled !== undefined
            ? await repo.setAgentEnabledTx(tx, cur.id, b.enabled)
            : await repo.updateAgentTx(
                tx,
                params.id,
                patch,
                b.serverIds,
                b.skillIds,
                null,
                b.subAgentIds,
                expAt,
                b.pluginBindings,
              ),
          'agent',
        ),
      upCfg || upBind || b.enabled === undefined,
    );
    return detailOrSummary(c, row, acc.permissionIds.includes('agents.config.read'));
  }),
  publish: os.publish.handler(async ({ context: c, input: { params, body } }) => {
    const cur = await authorizedAgent(c, params.id, 'agents.publish');
    await validateDef(c, cur, requireFound(await repo.loadLiveDefinition(c.db, cur.id), 'agent'));
    const [full, note] = [await canReadCfg(c, cur.id), body.note ?? null];
    const row = await repo.retryOnVersionConflict(() =>
      auditedMutation(
        c,
        { domain: 'agent', action: 'published', target: (r: { id: string }) => r.id, input: { note } },
        async (tx) => requireFound(await repo.publishCurrentTx(tx, cur.id, note), 'agent'),
      ),
    );
    return detailOrSummary(c, row, full);
  }),
  offline: os.offline.handler(async ({ context: c, input: { params } }) => {
    const cur = await authorizedAgent(c, params.id, 'agents.enable');
    const full = await canReadCfg(c, cur.id);
    const row = await auditedMutation(
      c,
      { domain: 'agent', action: 'offline', target: (r: { id: string }) => r.id },
      async (tx) => requireFound(await repo.setAgentEnabledTx(tx, cur.id, false), 'agent'),
    );
    return detailOrSummary(c, row, full);
  }),
  trial: os.trial.handler(async ({ context: c, input: { params, body } }) => {
    const cur = await authorizedAgent(c, params.id, ['agents.config.update', 'agents.read', 'agents.use']);
    const idemp = {
      scope: 'agents.trial',
      actor: requireUser(c).businessId,
      payload: { agentId: cur.id, prompt: body.prompt },
    };
    return withIdempotency(c, idemp, async () => {
      const def = requireFound(await repo.loadLiveDefinition(c.db, cur.id), 'agent');
      await validateDef(c, cur, def);
      return U.startAgentTrial(c, cur, def, body.prompt);
    });
  }),
  delete: os.delete.handler(async ({ context: c, input: { params } }) => {
    const cur = await authorizedAgent(c, params.id, 'agents.delete');
    await auditedMutation(c, { domain: 'agent', action: 'deleted', target: cur.id }, async (tx) => {
      if (!(await repo.softDeleteAgent(tx, cur.id))) return notFound('agent');
    });
  }),
  files: os.files.handler(async ({ context: c, input: { params } }) => {
    const cur = await authorizedAgent(c, params.id, 'agents.files.read');
    if (cur.hooksEnabled || (await repo.listHookFiles(c.db, cur.id)).length > 0)
      await authorizeObject(
        c,
        'agents.hooks.read',
        { agentId: cur.id, createdBy: cur.createdBy },
        OBJECT_MISSING_MESSAGE,
      );
    const ids = [cur.id, ...(await repo.listSubAgents(c.db, cur.id)).filter((r) => r.enabled).map((r) => r.id)];
    const [sMap, skMap, pBinds] = await Promise.all([
      repo.getBoundServersByAgentIds(c.db, ids),
      repo.getBoundSkillsByAgentIds(c.db, ids),
      allRepo.servers.listAgentPluginBindings(c.db, cur.id),
    ]);
    await U.authorizeBoundResources(c, {
      serverIds: [...new Set([...sMap.values()].flat().map((r) => r.id))],
      skillIds: [...new Set([...skMap.values()].flat().map((r) => r.id))],
      pluginIds: pBinds.map(({ plugin }) => plugin.id),
      runtimeEnvironmentId: cur.runtimeEnvironmentId ?? undefined,
    });
    return requireFound(await renderAgentWorkspace(c, cur.id), 'agent');
  }),
  versions: os.versions.handler(async ({ context: c, input: { params } }) =>
    repo.listAgentVersions(c.db, (await authorizedAgent(c, params.id, 'agents.versions.read')).id),
  ),
  version: os.version.handler(async ({ context: c, input: { params } }) =>
    U.getAgentVersionDetail(
      c,
      await authorizedAgent(c, params.id, 'agents.versions.read'),
      params.version,
      VERSION_MISSING,
    ),
  ),
  rollback: os.rollback.handler(async ({ context: c, input: { params, body } }) => {
    const cur = await authorizedAgent(c, params.id, ['agents.versions.restore', 'agents.publish']);
    const [full, target] = [await canReadCfg(c, cur.id), await repo.getAgentVersion(c.db, cur.id, body.version)];
    if (!target) return fail('NOT_FOUND', VERSION_MISSING);
    await U.authorizeBoundResources(c, U.defResources(target.definition));
    await validateDef(c, cur, target.definition);
    return detailOrSummary(
      c,
      await U.publishAgentDefinitionRollback(c, cur, { version: target.version, definition: target.definition }),
      full,
    );
  }),
  memory: os.memory.handler(async ({ context: c, input: { params } }) =>
    listMemoryFiles(c.config.WORKSPACES_DIR, (await authorizedAgent(c, params.id, 'agents.memory.read')).slug),
  ),
  memoryFile: os.memoryFile.handler(async ({ context: c, input: { params, query } }) =>
    requireFound(
      await readMemoryFile(
        c.config.WORKSPACES_DIR,
        (await authorizedAgent(c, params.id, 'agents.memory.read')).slug,
        query.name,
      ),
      'agent',
    ),
  ),
  writeMemory: os.writeMemory.handler(async ({ context: c, input: { params, query, body } }) => {
    const { agent, result } = await withLockedMem(
      c,
      params.id,
      'agents.memory.write',
      (agentId) => ({ kind: 'agent_memory', agentId, name: query.name }),
      async (row, _u, _t, write) => {
        await write({ manualContent: body.content, ...(body.before !== undefined && { beforeContent: body.before }) });
        return (
          (await readMemoryFile(c.config.WORKSPACES_DIR, row.slug, query.name)) ??
          fail('INTERNAL_ERROR', 'memory file disappeared after write')
        );
      },
    );
    await U.auditAgent(c, 'memory.write', agent.id, { name: query.name });
    return result;
  }),
  deleteMemory: os.deleteMemory.handler(async ({ context: c, input: { params, query, body } }) => {
    const { agent, result } = await withLockedMem(
      c,
      params.id,
      'agents.memory.write',
      (agentId) => ({ kind: 'agent_memory', agentId, name: query.name }),
      async (_row, uid, target, write) => {
        const cur = await readMemoryTarget(c.db, c.config.WORKSPACES_DIR, target, uid);
        if (cur.content === null && (body?.before === undefined || body.before === null)) return false;
        await write({ manualContent: null, ...(body?.before !== undefined && { beforeContent: body.before }) });
        return true;
      },
    );
    if (!result) return notFound('agent');
    await U.auditAgent(c, 'memory.delete', agent.id, { name: query.name });
  }),
  rules: os.rules.handler(async ({ context: c, input: { params } }) =>
    repo.listRules(c.db, (await authorizedAgent(c, params.id, 'agents.rules.read')).id),
  ),
  writeRule: os.writeRule.handler(async ({ context: c, input: { params, body } }) => {
    const { agent, result } = await withLockedMem(
      c,
      params.id,
      'agents.rules.write',
      (agentId) => ({ kind: 'agent_rule', agentId, slug: params.slug }),
      async (row, _u, _t, write) => {
        await write({
          after: { content: body.content, globs: body.globs, index: null },
          ...(body.before !== undefined && { beforeContent: body.before }),
        });
        return (await getRule(c, row.id, params.slug)) ?? fail('INTERNAL_ERROR', 'rule disappeared after write');
      },
    );
    await U.auditAgent(c, 'rule.written', agent.id, { slug: result.slug });
    return result;
  }),
  deleteRule: os.deleteRule.handler(async ({ context: c, input: { params, body } }) => {
    const { agent, result } = await withLockedMem(
      c,
      params.id,
      'agents.rules.write',
      (agentId) => ({ kind: 'agent_rule', agentId, slug: params.slug }),
      async (row, _u, _t, write) => {
        if (!(await getRule(c, row.id, params.slug)) && (body?.before === undefined || body.before === null))
          return false;
        await write({
          after: { content: null, globs: '', index: null },
          ...(body?.before !== undefined && { beforeContent: body.before }),
        });
        return true;
      },
    );
    if (!result) return notFound('agent');
    await U.auditAgent(c, 'rule.deleted', agent.id, { slug: params.slug });
  }),
  outputStyles: os.outputStyles.handler(async ({ context: c, input: { params } }) =>
    repo.listOutputStyles(c.db, (await authorizedAgent(c, params.id, 'agents.styles.read')).id),
  ),
  writeOutputStyle: os.writeOutputStyle.handler(async ({ context: c, input: { params, body } }) => {
    const a = await authorizedAgent(c, params.id, 'agents.styles.write');
    return draftAuditedTx(
      c,
      a.id,
      {
        domain: 'agent',
        action: 'output_style.written',
        target: a.id,
        input: (r: { slug: string }) => ({ slug: r.slug }),
      },
      (tx) => repo.upsertOutputStyle(tx, a.id, { slug: params.slug, ...body }),
    );
  }),
  unselectOutputStyle: os.unselectOutputStyle.handler(({ context: c, input: { params } }) =>
    mutateStyle(c, params.id, params.slug, 'output_style.unselected', repo.unselectOutputStyle),
  ),
  deleteOutputStyle: os.deleteOutputStyle.handler(({ context: c, input: { params } }) =>
    mutateStyle(c, params.id, params.slug, 'output_style.deleted', repo.deleteOutputStyle),
  ),
  hooks: os.hooks.handler(async ({ context: c, input: { params } }) => {
    const a = await authorizedAgent(c, params.id, 'agents.hooks.read');
    return { enabled: a.hooksEnabled, config: a.hooksConfig, files: await repo.listHookFiles(c.db, a.id) };
  }),
  writeHooksSettings: os.writeHooksSettings.handler(async ({ context: c, input: { params, body } }) => {
    const a = await authorizedAgent(c, params.id, 'agents.hooks.write');
    await draftAuditedTx(
      c,
      a.id,
      { domain: 'agent', action: 'hooks.settings.updated', target: a.id, input: { enabled: body.enabled } },
      async (tx) => {
        if (!(await repo.updateHooksSettings(tx, a.id, body))) return notFound('agent');
        return true;
      },
    );
    return { ...body, files: await repo.listHookFiles(c.db, a.id) };
  }),
  writeHookFile: os.writeHookFile.handler(async ({ context: c, input: { params, body } }) => {
    const a = await authorizedAgent(c, params.id, 'agents.hooks.write');
    const existing = await repo.listHookFiles(c.db, a.id);
    if (existing.length >= S.AGENT_HOOK_FILE_LIMIT && !existing.some((f) => f.path === body.path))
      fail('INVALID_INPUT', `hook 脚本最多 ${S.AGENT_HOOK_FILE_LIMIT} 个，请先删除不用的脚本`);
    return draftAuditedTx(
      c,
      a.id,
      {
        domain: 'agent',
        action: 'hook.file.updated',
        target: a.id,
        input: (r: { path: string }) => ({ path: r.path }),
      },
      (tx) => repo.upsertHookFile(tx, a.id, body),
    );
  }),
  deleteHookFile: os.deleteHookFile.handler(async ({ context: c, input: { params, query } }) => {
    const a = await authorizedAgent(c, params.id, 'agents.hooks.write');
    await draftAuditedTx(
      c,
      a.id,
      { domain: 'agent', action: 'hook.file.deleted', target: a.id, input: { path: query.path } },
      async (tx) => {
        if (!(await repo.deleteHookFile(tx, a.id, query.path)))
          fail('NOT_FOUND', 'hook 脚本不存在，可能已被删除；请刷新后重试');
        return true;
      },
    );
  }),
  members: os.members.handler(async ({ context: c, input: { params } }) => {
    const row = await authorizedAgent(c, params.id, 'agents.members.manage');
    return { ownerBusinessId: row.ownerBusinessId, members: await allRepo.access.listAgentMembers(c.db, row.id) };
  }),
  setMember: os.setMember.handler(async ({ context: c, input: { params, body } }) => {
    const row = await authorizedAgent(c, params.id, 'agents.members.manage');
    if (!(await allRepo.access.hasBusinessHistory(c.db, params.businessId)))
      return invalid('该业务 ID 尚未登记为人员，无法授权；请先在账户中添加该人员');
    return auditedMutation(
      c,
      { domain: 'agent', action: 'member.updated', target: row.id, input: params.businessId },
      (tx) => allRepo.access.setAgentMember(tx, row.id, { businessId: params.businessId, ...body }),
    );
  }),
  deleteMember: os.deleteMember.handler(async ({ context: c, input: { params } }) => {
    const row = await authorizedAgent(c, params.id, 'agents.members.manage');
    if (params.businessId === row.ownerBusinessId) return invalid('负责人不是可删除的成员行；需要变更负责人请使用转交');
    await auditedMutation(
      c,
      { domain: 'agent', action: 'member.deleted', target: row.id, input: params.businessId },
      async (tx) => {
        if (!(await allRepo.access.deleteAgentMember(tx, row.id, params.businessId)))
          return fail('NOT_FOUND', '该成员不存在，可能已被移除');
      },
    );
  }),
  transfer: os.transfer.handler(async ({ context: c, input: { params, body } }) =>
    U.transferAgent(c, await authorizedAgent(c, params.id, 'agents.transfer'), body.ownerBusinessId),
  ),
  identities: os.identities.handler(async ({ context: c, input: { query: q } }) => {
    await authorizedAgent(c, q.agentId, 'agents.members.manage');
    return allRepo.access.listIdentities(c.db, {
      limit: q.limit,
      offset: q.offset,
      ...(q.q !== undefined && { q: q.q }),
    });
  }),
});
