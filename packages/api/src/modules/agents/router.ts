import { agentsContract } from '@agentport/contract/agents';
import { fail, notFound, parseAgentMd } from '@agentport/core';
import { repo as allRepo, schema, type Transaction } from '@agentport/db';
import {
  AGENT_HOOK_FILE_LIMIT,
  type AgentDefinition,
  decodeCursor,
  SUB_AGENT_PLUGIN_BINDING_MESSAGE,
  utcMonthStart,
} from '@agentport/shared';
import type { Router } from '@orpc/server';
import { and, eq } from 'drizzle-orm';
import {
  accessFilter,
  agentAccess,
  authorize,
  authorizeObject,
  requireUser,
} from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { OBJECT_MISSING_MESSAGE, rethrowConflict } from '../../http/errors.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { invalidCursor, requireCursorPage } from '../../http/pagination.js';
import { isoDates, pickIso } from '../../lib/iso.js';
import {
  readMemoryTarget,
  withMemoryTargetLock,
  writeMemoryTargetLocked,
} from '../memory/changes.js';
import { listMemoryFiles, readMemoryFile } from '../memory/memory-files.js';
import { authorizeAgent, authorizedAgent } from './access.js';
import {
  agentDetail,
  agentReferenceConflict,
  agentSlugConflictMessage,
  auditAgent,
  authorizeBoundResources,
  defResources,
  getAgentVersionDetail,
  loadAgentBindingOptions,
  publishAgentDefinitionRollback,
  restoreAgentVersion,
  startAgentTrial,
  toWrite,
  transferAgent,
  validateRuntimeEnvironment,
  validateSubAgents,
} from './use-cases.js';
import { renderAgentWorkspace } from './workspace.js';
import { toAgentPatch, unsupportedAllowedTool } from './write.js';

const repo = allRepo.agents;
const invalid = (m: string) => fail('INVALID_INPUT', m);
const VERSION_MISSING = '该版本不存在，可能已被清理；请刷新版本列表';
const STYLE_MISSING = '该输出风格不存在，可能已被删除';
const SUB_AGENT_NESTED_ERROR = 'a sub-agent cannot have its own sub-agents';
const SUMMARY_KEYS = [
  'id',
  'name',
  'description',
  'enabled',
  'isDefault',
  'createdBy',
  'ownerBusinessId',
  'slug',
  'role',
  'model',
  'uiFormat',
  'parentId',
  'visibility',
  'tags',
  'archivedAt',
  'deletedAt',
  'createdAt',
] as const;
const CONFIG_FIELDS = [
  'name',
  'role',
  'description',
  'model',
  'systemPrompt',
  'allowedTools',
  'disallowedTools',
  'permissionMode',
  'uiFormat',
  'effort',
  'maxTurns',
  'maxBudgetUsd',
  'monthlyBudgetUsd',
  'budgetAlertRatio',
  'timeoutMs',
  'runtimeEnvironmentId',
  'visibility',
  'tags',
] as const;

const toSummary = (
  r: allRepo.agents.AgentRow,
  serverIds?: string[],
  ex: { isFavorite?: boolean; lastUsedAt?: string | null } = {},
) =>
  pickIso(r, SUMMARY_KEYS, {
    isFavorite: ex.isFavorite ?? false,
    lastUsedAt: ex.lastUsedAt ?? null,
    ...(serverIds === undefined ? {} : { serverIds }),
  });

const toListSummary = (r: Awaited<ReturnType<typeof repo.listAgentReference>>['items'][number]) =>
  toSummary(r, r.serverIds ?? undefined, {
    isFavorite: r.isFavorite,
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  });

const listingAccess = (ctx: RequestContext) => {
  const { businessId, grants } = requireUser(ctx);
  const scopes = (p: string) => grants.filter((g) => g.permissionId === p).map((g) => g.scope);
  return {
    access: { businessId, scopes: scopes('agents.read') },
    configAccess: { businessId, scopes: scopes('agents.config.read') },
  };
};

async function authSubAgents(ctx: RequestContext, ids: string[]) {
  for (const id of ids) {
    const child = await repo.getAgent(ctx.db, id);
    if (child) await authorizeAgent(ctx, child, 'agents.bindings.manage');
  }
}

async function validateDef(
  ctx: RequestContext,
  cur: allRepo.agents.AgentRow,
  def: AgentDefinition,
) {
  const { agent } = def;
  const err =
    (await validateRuntimeEnvironment(ctx.db, agent.runtimeEnvironmentId)) ??
    unsupportedAllowedTool(agent.allowedTools) ??
    (cur.parentId !== null && agent.subAgentIds.length > 0 ? SUB_AGENT_NESTED_ERROR : undefined) ??
    (await validateSubAgents(ctx.db, cur.id, agent.subAgentIds));
  if (err) invalid(err);
  await authSubAgents(ctx, agent.subAgentIds);
  await repo.assertDefinitionResources(ctx.db, def);
}

const canReadCfg = async (ctx: RequestContext, id: string) =>
  (await agentAccess(ctx, id)).permissionIds.includes('agents.config.read');

const detailOrSummary = async (ctx: RequestContext, row: allRepo.agents.AgentRow, full: boolean) =>
  full
    ? { kind: 'detail' as const, agent: await agentDetail(ctx.db, row) }
    : { kind: 'summary' as const, agent: toSummary(row) };

const draftTx = <T>(
  ctx: RequestContext,
  agentId: string,
  fn: (tx: Transaction) => Promise<T>,
  skip?: (r: T) => boolean,
) =>
  repo.retryOnVersionConflict(() =>
    ctx.db.transaction(async (tx) => {
      const r = await fn(tx);
      if (!skip?.(r)) await repo.recordDraftVersionTx(tx, agentId, null);
      return r;
    }),
  );

const os = routerFor(agentsContract);
export const agentsRouter: Router<typeof agentsContract, RequestContext> = os.router({
  list: os.list.handler(async ({ context: ctx, input: { query } }) => {
    const anchor = query.cursor === undefined ? undefined : decodeCursor(query.cursor, 2);
    if (query.cursor !== undefined && (!anchor?.[1] || anchor.some((p) => p.includes('\0'))))
      return invalidCursor();
    const page = requireCursorPage(
      await repo.listAgents(ctx.db, {
        ...query,
        ...(anchor ? { cursor: anchor[1], cursorSort: anchor[0] } : {}),
        ...listingAccess(ctx),
      }),
    );
    return { items: page.items.map(toListSummary), nextCursor: page.nextCursor };
  }),
  reference: os.reference.handler(async ({ context: ctx }) => {
    const { access, configAccess } = listingAccess(ctx);
    const { items, truncated } = await repo.listAgentReference(ctx.db, access, configAccess);
    return { items: items.map(toListSummary), truncated };
  }),
  tags: os.tags.handler(async ({ context: ctx }) => ({
    items: await repo.listAgentTags(ctx.db, accessFilter(ctx, 'agents.read')),
  })),
  favorite: os.favorite.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, 'agents.use');
    return {
      favorite: await repo.setAgentFavorite(
        ctx.db,
        requireUser(ctx).businessId,
        cur.id,
        input.body.favorite,
      ),
    };
  }),
  archive: os.archive.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, 'agents.delete');
    const row = requireFound(await repo.archiveAgent(ctx.db, cur.id), 'agent');
    await auditAgent(ctx, 'archived', row.id);
    return toSummary(row);
  }),
  restore: os.restore.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, 'agents.delete');
    const row = requireFound(await repo.restoreAgent(ctx.db, cur.id), 'agent');
    await auditAgent(ctx, 'restored', row.id);
    return toSummary(row);
  }),
  create: os.create.handler(async ({ context: ctx, input: { body } }) => {
    const { businessId } = requireUser(ctx);
    await authorize(ctx, 'agents.create');
    const err =
      unsupportedAllowedTool(body.allowedTools ?? []) ??
      (await validateSubAgents(ctx.db, null, body.subAgentIds)) ??
      (await validateRuntimeEnvironment(ctx.db, body.runtimeEnvironmentId));
    if (err) return invalid(err);
    await authSubAgents(ctx, body.subAgentIds);
    await authorizeBoundResources(ctx, {
      serverIds: body.serverIds,
      skillIds: body.skillIds,
      pluginIds: body.pluginBindings.map((b) => b.pluginId),
      runtimeEnvironmentId: body.runtimeEnvironmentId,
    });
    const { serverIds, skillIds, subAgentIds, pluginBindings, ...rest } = body;
    try {
      const row = await repo.createAgent(
        ctx.db,
        toWrite(rest, businessId),
        serverIds,
        skillIds,
        subAgentIds,
        pluginBindings,
      );
      await auditAgent(ctx, 'created', row.id, body);
      return repo.toAgent(row, serverIds, skillIds, subAgentIds, pluginBindings);
    } catch (e) {
      rethrowConflict(e, agentSlugConflictMessage, agentReferenceConflict);
    }
  }),
  duplicate: os.duplicate.handler(async ({ context: ctx, input }) => {
    const { businessId } = requireUser(ctx);
    const src = await authorizedAgent(ctx, input.params.id, 'agents.clone');
    await authorize(ctx, 'agents.create');
    const [serverIds, skillIds, pBinds] = await Promise.all([
      repo.getAgentServerIds(ctx.db, src.id),
      repo.getAgentSkillIds(ctx.db, src.id),
      allRepo.servers.listAgentPluginBindingInputs(ctx.db, [src.id]),
    ]);
    await authorizeBoundResources(ctx, {
      serverIds,
      skillIds,
      pluginIds: (pBinds.get(src.id) ?? []).map((b) => b.pluginId),
      runtimeEnvironmentId: src.runtimeEnvironmentId,
    });
    try {
      const row = requireFound(
        await repo.duplicateAgent(ctx.db, src.id, input.body, businessId),
        'agent',
      );
      await auditAgent(ctx, 'duplicated', row.id, { sourceId: src.id });
      return row;
    } catch (e) {
      rethrowConflict(e, agentSlugConflictMessage, agentReferenceConflict);
    }
  }),
  importFile: os.importFile.handler(async ({ context: ctx, input }) => {
    const { businessId } = requireUser(ctx);
    await authorize(ctx, 'agents.create');
    const { agent: imp, warnings } = parseAgentMd(input.body.agentMd);
    const { serverIds, skillIds, subAgentIds, pluginBindings, ...rest } = imp;
    await authSubAgents(ctx, subAgentIds);
    await authorizeBoundResources(ctx, {
      serverIds,
      skillIds,
      pluginIds: pluginBindings.map((b) => b.pluginId),
    });
    try {
      const row = await repo.createAgent(
        ctx.db,
        toWrite(rest, businessId),
        serverIds,
        skillIds,
        subAgentIds,
        pluginBindings,
      );
      await auditAgent(ctx, 'imported', row.id, { slug: row.slug });
      return {
        agent: repo.toAgent(row, serverIds, skillIds, subAgentIds, pluginBindings),
        warnings,
      };
    } catch (e) {
      rethrowConflict(e, agentSlugConflictMessage, agentReferenceConflict);
    }
  }),
  options: os.options.handler(({ context }) => loadAgentBindingOptions(context)),
  get: os.get.handler(async ({ context: ctx, input }) =>
    agentDetail(ctx.db, await authorizedAgent(ctx, input.params.id, 'agents.config.read')),
  ),
  budget: os.budget.handler(async ({ context: ctx, input }) => {
    const row = await authorizedAgent(ctx, input.params.id, 'agents.config.read');
    const periodStart = utcMonthStart();
    const spentUsd = await repo.sumAgentSpendSince(ctx.db, row.id, periodStart);
    const monthlyBudgetUsd = row.monthlyBudgetUsd === null ? null : Number(row.monthlyBudgetUsd);
    const budgetAlertRatio = Number(row.budgetAlertRatio);
    return {
      monthlyBudgetUsd,
      budgetAlertRatio,
      periodStart: periodStart.toISOString(),
      spentUsd,
      ratio: monthlyBudgetUsd === null ? null : spentUsd / monthlyBudgetUsd,
      state:
        monthlyBudgetUsd === null
          ? ('unlimited' as const)
          : spentUsd >= monthlyBudgetUsd
            ? ('exceeded' as const)
            : spentUsd >= monthlyBudgetUsd * budgetAlertRatio
              ? ('alert' as const)
              : ('ok' as const),
    };
  }),
  access: os.access.handler(async ({ context: ctx, input }) => {
    const row = requireFound(await repo.getAgent(ctx.db, input.params.id), 'agent');
    const res = await agentAccess(ctx, row.id);
    return res.permissionIds.includes('agents.read') ? res : notFound('agent');
  }),
  update: os.update.handler(async ({ context: ctx, input: { params, body } }) => {
    const toolErr = unsupportedAllowedTool(body.allowedTools ?? []);
    if (toolErr) return invalid(toolErr);
    const cur = requireFound(await repo.getAgent(ctx.db, params.id), 'agent');
    const acc = await agentAccess(ctx, cur.id);
    if (!acc.permissionIds.includes('agents.read')) return notFound('agent');
    const upCfg = CONFIG_FIELDS.some((k) => body[k] !== undefined);
    const upBind =
      (body.serverIds ?? body.skillIds ?? body.pluginBindings ?? body.subAgentIds) !== undefined;
    if (!upCfg && !upBind && body.enabled === undefined) return invalid('请至少提供一个可修改字段');
    if (upCfg) await authorizeAgent(ctx, cur, 'agents.config.update');
    if (upBind) await authorizeAgent(ctx, cur, 'agents.bindings.manage');
    if (body.enabled !== undefined) await authorizeAgent(ctx, cur, 'agents.enable');
    if (
      (body.serverIds ?? body.skillIds ?? body.pluginBindings ?? body.runtimeEnvironmentId) !==
      undefined
    ) {
      await authorizeBoundResources(ctx, {
        serverIds: body.serverIds,
        skillIds: body.skillIds,
        pluginIds: body.pluginBindings?.map((b) => b.pluginId),
        runtimeEnvironmentId: body.runtimeEnvironmentId,
      });
    }
    if (body.runtimeEnvironmentId !== undefined) {
      const e = await validateRuntimeEnvironment(ctx.db, body.runtimeEnvironmentId);
      if (e) return invalid(e);
    }
    if (body.slug !== undefined && body.slug !== cur.slug)
      return invalid('slug 是工作区目录名，创建后不能修改；需要新名称请另建智能体');
    if (body.subAgentIds !== undefined) {
      if (cur.parentId !== null && body.subAgentIds.length > 0)
        return invalid(SUB_AGENT_NESTED_ERROR);
      const e = await validateSubAgents(ctx.db, cur.id, body.subAgentIds);
      if (e) return invalid(e);
      await authSubAgents(ctx, body.subAgentIds);
    }
    if (cur.parentId !== null && (body.pluginBindings?.length ?? 0) > 0)
      return invalid(SUB_AGENT_PLUGIN_BINDING_MESSAGE);
    try {
      const row = requireFound(
        !upCfg && !upBind && body.enabled !== undefined
          ? await repo.setAgentEnabled(ctx.db, cur.id, body.enabled)
          : await repo.updateAgent(
              ctx.db,
              params.id,
              toAgentPatch(body),
              body.serverIds,
              body.skillIds,
              null,
              body.subAgentIds,
              body.expectedUpdatedAt === undefined ? undefined : new Date(body.expectedUpdatedAt),
              body.pluginBindings,
            ),
        'agent',
      );
      await auditAgent(ctx, 'updated', row.id, body);
      return detailOrSummary(ctx, row, acc.permissionIds.includes('agents.config.read'));
    } catch (e) {
      rethrowConflict(e, agentSlugConflictMessage, agentReferenceConflict);
    }
  }),
  publish: os.publish.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, 'agents.publish');
    const def = requireFound(await repo.loadLiveDefinition(ctx.db, cur.id), 'agent');
    await validateDef(ctx, cur, def);
    const full = await canReadCfg(ctx, cur.id);
    const row = requireFound(
      await repo.publishCurrent(ctx.db, cur.id, input.body.note ?? null),
      'agent',
    );
    await auditAgent(ctx, 'published', row.id, { note: input.body.note ?? null });
    return detailOrSummary(ctx, row, full);
  }),
  offline: os.offline.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, 'agents.enable');
    const full = await canReadCfg(ctx, cur.id);
    const row = requireFound(await repo.setAgentEnabled(ctx.db, cur.id, false), 'agent');
    await auditAgent(ctx, 'offline', row.id);
    return detailOrSummary(ctx, row, full);
  }),
  trial: os.trial.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, [
      'agents.config.update',
      'agents.read',
      'agents.use',
    ]);
    const def = requireFound(await repo.loadLiveDefinition(ctx.db, cur.id), 'agent');
    await validateDef(ctx, cur, def);
    return startAgentTrial(ctx, cur, def, input.body.prompt);
  }),
  delete: os.delete.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, 'agents.delete');
    if (!(await repo.softDeleteAgent(ctx.db, cur.id))) return notFound('agent');
    await auditAgent(ctx, 'deleted', cur.id);
  }),
  files: os.files.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, 'agents.files.read');
    if (cur.hooksEnabled || (await repo.listHookFiles(ctx.db, cur.id)).length > 0)
      await authorizeObject(
        ctx,
        'agents.hooks.read',
        { agentId: cur.id, createdBy: cur.createdBy },
        OBJECT_MISSING_MESSAGE,
      );
    const ids = [
      cur.id,
      ...(await repo.listSubAgents(ctx.db, cur.id)).filter((r) => r.enabled).map((r) => r.id),
    ];
    const [sMap, skMap, pBinds] = await Promise.all([
      repo.getBoundServersByAgentIds(ctx.db, ids),
      repo.getBoundSkillsByAgentIds(ctx.db, ids),
      allRepo.servers.listAgentPluginBindings(ctx.db, cur.id),
    ]);
    await authorizeBoundResources(ctx, {
      serverIds: [...new Set([...sMap.values()].flat().map((r) => r.id))],
      skillIds: [...new Set([...skMap.values()].flat().map((r) => r.id))],
      pluginIds: pBinds.map(({ plugin }) => plugin.id),
      runtimeEnvironmentId: cur.runtimeEnvironmentId ?? undefined,
    });
    const files = requireFound(await renderAgentWorkspace(ctx, cur.id), 'agent');
    if (input.query.reveal === '1') ctx.responseHeaders.set('Cache-Control', 'no-store');
    return files;
  }),
  versions: os.versions.handler(async ({ context: ctx, input }) =>
    repo.listAgentVersions(
      ctx.db,
      (await authorizedAgent(ctx, input.params.id, 'agents.versions.read')).id,
    ),
  ),
  version: os.version.handler(async ({ context: ctx, input }) =>
    getAgentVersionDetail(
      ctx,
      await authorizedAgent(ctx, input.params.id, 'agents.versions.read'),
      input.params.version,
      VERSION_MISSING,
    ),
  ),
  rollback: os.rollback.handler(async ({ context: ctx, input }) => {
    const cur = await authorizedAgent(ctx, input.params.id, [
      'agents.versions.restore',
      'agents.publish',
    ]);
    const full = await canReadCfg(ctx, cur.id);
    const target = await repo.getAgentVersion(ctx.db, cur.id, input.body.version);
    if (!target) return fail('NOT_FOUND', VERSION_MISSING);
    if (target.definition) {
      await authorizeBoundResources(ctx, defResources(target.definition));
      await validateDef(ctx, cur, target.definition);
      return detailOrSummary(
        ctx,
        await publishAgentDefinitionRollback(ctx, cur, {
          version: target.version,
          definition: target.definition,
        }),
        full,
      );
    }
    const snap = target.snapshot;
    await authorizeBoundResources(ctx, {
      serverIds: snap.serverIds ?? [],
      skillIds: snap.skillIds ?? [],
      pluginIds: (snap.pluginBindings ?? []).map((b) => b.pluginId),
      runtimeEnvironmentId: snap.runtimeEnvironmentId,
    });
    const subIds = snap.subAgentIds as string[] | undefined;
    const err =
      (await validateRuntimeEnvironment(ctx.db, snap.runtimeEnvironmentId ?? null)) ??
      unsupportedAllowedTool(snap.allowedTools) ??
      (subIds && cur.parentId !== null && subIds.length > 0 ? SUB_AGENT_NESTED_ERROR : undefined) ??
      (subIds ? await validateSubAgents(ctx.db, cur.id, subIds) : undefined);
    if (err) return invalid(err);
    if (subIds) await authSubAgents(ctx, subIds);
    return detailOrSummary(ctx, await restoreAgentVersion(ctx, cur, target), full);
  }),
  memory: os.memory.handler(async ({ context: ctx, input }) =>
    listMemoryFiles(
      ctx.config.WORKSPACES_DIR,
      (await authorizedAgent(ctx, input.params.id, 'agents.memory.read')).slug,
    ),
  ),
  memoryFile: os.memoryFile.handler(async ({ context: ctx, input }) =>
    requireFound(
      await readMemoryFile(
        ctx.config.WORKSPACES_DIR,
        (await authorizedAgent(ctx, input.params.id, 'agents.memory.read')).slug,
        input.params.name,
      ),
      'agent',
    ),
  ),
  writeMemory: os.writeMemory.handler(async ({ context: ctx, input }) => {
    const uid = requireUser(ctx).businessId;
    const row = await authorizedAgent(ctx, input.params.id, 'agents.memory.write');
    const target = { kind: 'agent_memory', agentId: row.id, name: input.params.name } as const;
    const file = await withMemoryTargetLock(ctx.client, target, uid, async () => {
      await writeMemoryTargetLocked(ctx.db, {
        workspacesDir: ctx.config.WORKSPACES_DIR,
        businessId: uid,
        target,
        manualContent: input.body.content,
        logger: ctx.log,
      });
      const written = await readMemoryFile(ctx.config.WORKSPACES_DIR, row.slug, input.params.name);
      if (!written) throw new Error('memory file disappeared after write');
      return written;
    });
    await auditAgent(ctx, 'memory.write', row.id, { name: input.params.name });
    return file;
  }),
  deleteMemory: os.deleteMemory.handler(async ({ context: ctx, input }) => {
    const uid = requireUser(ctx).businessId;
    const row = await authorizedAgent(ctx, input.params.id, 'agents.memory.write');
    const target = { kind: 'agent_memory', agentId: row.id, name: input.params.name } as const;
    const ok = await withMemoryTargetLock(ctx.client, target, uid, async () => {
      if ((await readMemoryTarget(ctx.db, ctx.config.WORKSPACES_DIR, target, uid)).content === null)
        return false;
      await writeMemoryTargetLocked(ctx.db, {
        workspacesDir: ctx.config.WORKSPACES_DIR,
        businessId: uid,
        target,
        manualContent: null,
        logger: ctx.log,
      });
      return true;
    });
    if (!ok) return notFound('agent');
    await auditAgent(ctx, 'memory.delete', row.id, { name: input.params.name });
  }),
  rules: os.rules.handler(async ({ context: ctx, input }) =>
    (
      await repo.listRules(
        ctx.db,
        (
          await authorizedAgent(ctx, input.params.id, 'agents.rules.read')
        ).id,
      )
    ).map((r) => isoDates(r)),
  ),
  writeRule: os.writeRule.handler(async ({ context: ctx, input }) => {
    const uid = requireUser(ctx).businessId;
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.rules.write');
    const target = { kind: 'agent_rule', agentId: agent.id, slug: input.params.slug } as const;
    const row = await withMemoryTargetLock(ctx.client, target, uid, async () => {
      await writeMemoryTargetLocked(ctx.db, {
        workspacesDir: ctx.config.WORKSPACES_DIR,
        businessId: uid,
        target,
        after: { content: input.body.content, globs: input.body.globs, index: null },
        logger: ctx.log,
      });
      const [rule] = await ctx.db
        .select()
        .from(schema.agentRules)
        .where(
          and(
            eq(schema.agentRules.agentId, agent.id),
            eq(schema.agentRules.slug, input.params.slug),
          ),
        )
        .limit(1);
      if (!rule) throw new Error('rule disappeared after write');
      return rule;
    });
    await auditAgent(ctx, 'rule.written', agent.id, { slug: row.slug });
    return isoDates(row);
  }),
  deleteRule: os.deleteRule.handler(async ({ context: ctx, input }) => {
    const uid = requireUser(ctx).businessId;
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.rules.write');
    const target = { kind: 'agent_rule', agentId: agent.id, slug: input.params.slug } as const;
    const ok = await withMemoryTargetLock(ctx.client, target, uid, async () => {
      const [rule] = await ctx.db
        .select({ id: schema.agentRules.id })
        .from(schema.agentRules)
        .where(
          and(
            eq(schema.agentRules.agentId, agent.id),
            eq(schema.agentRules.slug, input.params.slug),
          ),
        )
        .limit(1);
      if (!rule) return false;
      await writeMemoryTargetLocked(ctx.db, {
        workspacesDir: ctx.config.WORKSPACES_DIR,
        businessId: uid,
        target,
        after: { content: null, globs: '', index: null },
        logger: ctx.log,
      });
      return true;
    });
    if (!ok) return notFound('agent');
    await auditAgent(ctx, 'rule.deleted', agent.id, { slug: input.params.slug });
  }),
  outputStyles: os.outputStyles.handler(async ({ context: ctx, input }) =>
    (
      await repo.listOutputStyles(
        ctx.db,
        (
          await authorizedAgent(ctx, input.params.id, 'agents.styles.read')
        ).id,
      )
    ).map((r) => isoDates(r)),
  ),
  writeOutputStyle: os.writeOutputStyle.handler(async ({ context: ctx, input }) => {
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.styles.write');
    const row = await draftTx(ctx, agent.id, (tx) =>
      repo.upsertOutputStyle(tx, agent.id, { slug: input.params.slug, ...input.body }),
    );
    await auditAgent(ctx, 'output_style.written', agent.id, { slug: row.slug });
    return isoDates(row);
  }),
  unselectOutputStyle: os.unselectOutputStyle.handler(async ({ context: ctx, input }) => {
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.styles.write');
    if (
      !(await draftTx(
        ctx,
        agent.id,
        (tx) => repo.unselectOutputStyle(tx, agent.id, input.params.slug),
        (v) => !v,
      ))
    )
      return fail('NOT_FOUND', STYLE_MISSING);
    await auditAgent(ctx, 'output_style.unselected', agent.id, { slug: input.params.slug });
  }),
  deleteOutputStyle: os.deleteOutputStyle.handler(async ({ context: ctx, input }) => {
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.styles.write');
    if (
      !(await draftTx(
        ctx,
        agent.id,
        (tx) => repo.deleteOutputStyle(tx, agent.id, input.params.slug),
        (v) => !v,
      ))
    )
      return fail('NOT_FOUND', STYLE_MISSING);
    await auditAgent(ctx, 'output_style.deleted', agent.id, { slug: input.params.slug });
  }),
  hooks: os.hooks.handler(async ({ context: ctx, input }) => {
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.hooks.read');
    return {
      enabled: agent.hooksEnabled,
      config: agent.hooksConfig,
      files: (await repo.listHookFiles(ctx.db, agent.id)).map((r) => isoDates(r)),
    };
  }),
  writeHooksSettings: os.writeHooksSettings.handler(async ({ context: ctx, input }) => {
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.hooks.write');
    if (
      !(await draftTx(
        ctx,
        agent.id,
        (tx) => repo.updateHooksSettings(tx, agent.id, input.body),
        (v) => !v,
      ))
    )
      return notFound('agent');
    await auditAgent(ctx, 'hooks.settings.updated', agent.id, { enabled: input.body.enabled });
    return {
      ...input.body,
      files: (await repo.listHookFiles(ctx.db, agent.id)).map((r) => isoDates(r)),
    };
  }),
  writeHookFile: os.writeHookFile.handler(async ({ context: ctx, input }) => {
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.hooks.write');
    const existing = await repo.listHookFiles(ctx.db, agent.id);
    if (
      existing.length >= AGENT_HOOK_FILE_LIMIT &&
      !existing.some((f) => f.path === input.body.path)
    )
      fail('INVALID_INPUT', `hook 脚本最多 ${AGENT_HOOK_FILE_LIMIT} 个，请先删除不用的脚本`);
    const row = await draftTx(ctx, agent.id, (tx) => repo.upsertHookFile(tx, agent.id, input.body));
    await auditAgent(ctx, 'hook.file.updated', agent.id, { path: row.path });
    return isoDates(row);
  }),
  deleteHookFile: os.deleteHookFile.handler(async ({ context: ctx, input }) => {
    const agent = await authorizedAgent(ctx, input.params.id, 'agents.hooks.write');
    if (
      !(await draftTx(
        ctx,
        agent.id,
        (tx) => repo.deleteHookFile(tx, agent.id, input.query.path),
        (v) => !v,
      ))
    )
      fail('NOT_FOUND', 'hook 脚本不存在，可能已被删除；请刷新后重试');
    await auditAgent(ctx, 'hook.file.deleted', agent.id, { path: input.query.path });
  }),
  members: os.members.handler(async ({ context: ctx, input }) => {
    const row = await authorizedAgent(ctx, input.params.id, 'agents.members.manage');
    return {
      ownerBusinessId: row.ownerBusinessId,
      members: await allRepo.access.listAgentMembers(ctx.db, row.id),
    };
  }),
  setMember: os.setMember.handler(async ({ context: ctx, input }) => {
    const row = await authorizedAgent(ctx, input.params.id, 'agents.members.manage');
    if (!(await allRepo.access.hasBusinessHistory(ctx.db, input.params.businessId)))
      return invalid('该业务 ID 尚未登记为人员，无法授权；请先在账户中添加该人员');
    const member = await allRepo.access.setAgentMember(ctx.db, row.id, {
      businessId: input.params.businessId,
      ...input.body,
    });
    await auditAgent(ctx, 'member.updated', row.id, input.params.businessId);
    return member;
  }),
  deleteMember: os.deleteMember.handler(async ({ context: ctx, input }) => {
    const row = await authorizedAgent(ctx, input.params.id, 'agents.members.manage');
    if (input.params.businessId === row.ownerBusinessId)
      return invalid('负责人不是可删除的成员行；需要变更负责人请使用转交');
    if (!(await allRepo.access.deleteAgentMember(ctx.db, row.id, input.params.businessId)))
      return fail('NOT_FOUND', '该成员不存在，可能已被移除');
    await auditAgent(ctx, 'member.deleted', row.id, input.params.businessId);
  }),
  transfer: os.transfer.handler(async ({ context: ctx, input }) =>
    transferAgent(
      ctx,
      await authorizedAgent(ctx, input.params.id, 'agents.transfer'),
      input.body.ownerBusinessId,
    ),
  ),
  identities: os.identities.handler(async ({ context: ctx, input: { query } }) => {
    await authorizedAgent(ctx, query.agentId, 'agents.members.manage');
    return allRepo.access.listIdentities(ctx.db, {
      limit: query.limit,
      offset: query.offset,
      ...(query.q === undefined ? {} : { q: query.q }),
    });
  }),
});
