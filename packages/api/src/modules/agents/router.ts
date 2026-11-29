import { agentsContract } from '@agentport/contract/agents';
import { notFound, parseAgentMd } from '@agentport/core';
import { repo as allRepo } from '@agentport/db';
import { decodeCursor, SUB_AGENT_PLUGIN_BINDING_MESSAGE, utcMonthStart } from '@agentport/shared';
import { implement, type Router } from '@orpc/server';
import {
  accessFilter,
  agentAccess,
  authorize,
  authorizeObject,
  requireUser,
} from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { OBJECT_MISSING_MESSAGE, rethrowConflict } from '../../http/errors.js';
import { invalidCursor } from '../../http/pagination.js';
import { loadOrNotFound, mapCursorPage } from '../../http/route-helpers.js';
import { authorizeAgent, authorizedAgent } from './access.js';
import { loadAgentBindingOptions, startAgentTrial } from './operations.js';
import {
  agentView,
  auditAgent,
  authorizeSubAgentBindings,
  invalid,
  repo,
  requireLoadedAgent,
  toListSummary,
  toSummary,
  validateDefinition,
  validateSubAgentList,
} from './shared.js';
import { subResourceHandlers } from './sub-resources.js';
import {
  agentDetail,
  agentReferenceConflict,
  agentSlugConflictMessage,
  authorizeBoundResources,
  createAgent,
  toWrite,
  validateRuntimeEnvironment,
} from './use-cases.js';
import { versionHandlers } from './versions.js';
import { renderAgentWorkspace } from './workspace.js';
import { toAgentPatch, unsupportedAllowedTool } from './write.js';

const BINDING_UPDATE_KEYS = ['serverIds', 'skillIds', 'pluginBindings', 'subAgentIds'] as const;
const NON_CONFIG_UPDATE_KEYS = new Set<string>([
  ...BINDING_UPDATE_KEYS,
  'enabled',
  'slug',
  'expectedUpdatedAt',
]);

function listingAccess(context: RequestContext) {
  const { businessId, grants } = requireUser(context);
  const scopesFor = (permissionId: string) =>
    grants.filter((grant) => grant.permissionId === permissionId).map((grant) => grant.scope);
  return {
    access: { businessId, scopes: scopesFor('agents.read') },
    configAccess: { businessId, scopes: scopesFor('agents.config.read') },
  };
}

async function setArchivedState(context: RequestContext, id: string, archived: boolean) {
  const current = await authorizedAgent(context, id, 'agents.delete');
  const row = requireLoadedAgent(
    await (archived ? repo.archiveAgent : repo.restoreAgent)(context.db, current.id),
  );
  await auditAgent(context, archived ? 'agent.archived' : 'agent.restored', row.id);
  return toSummary(row);
}

const os = implement(agentsContract).$context<RequestContext>();
export const agentsRouter: Router<typeof agentsContract, RequestContext> = os.router({
  list: os.list.handler(async ({ context, input }) => {
    const { cursor } = input.query;
    const anchor = cursor === undefined ? undefined : decodeCursor(cursor, 2);
    if (
      cursor !== undefined &&
      (!anchor || anchor[1] === undefined || anchor.some((part) => part.includes('\0')))
    ) {
      return invalidCursor();
    }
    return mapCursorPage(
      await repo.listAgents(context.db, {
        ...input.query,
        ...(anchor == null ? {} : { cursor: anchor[1], cursorSort: anchor[0] }),
        ...listingAccess(context),
      }),
      toListSummary,
    );
  }),
  reference: os.reference.handler(async ({ context }) => {
    const { access, configAccess } = listingAccess(context);
    const { items, truncated } = await repo.listAgentReference(context.db, access, configAccess);
    return { items: items.map(toListSummary), truncated };
  }),
  tags: os.tags.handler(async ({ context }) => ({
    items: await repo.listAgentTags(context.db, accessFilter(context, 'agents.read')),
  })),
  favorite: os.favorite.handler(async ({ context, input }) => {
    const principal = requireUser(context);
    const current = await authorizedAgent(context, input.params.id, 'agents.use');
    return {
      favorite: await repo.setAgentFavorite(
        context.db,
        principal.businessId,
        current.id,
        input.body.favorite,
      ),
    };
  }),
  archive: os.archive.handler(({ context, input }) =>
    setArchivedState(context, input.params.id, true),
  ),
  restore: os.restore.handler(({ context, input }) =>
    setArchivedState(context, input.params.id, false),
  ),
  create: os.create.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    await authorize(context, 'agents.create');
    const input = routeInput.body;
    const toolError = unsupportedAllowedTool(input.allowedTools ?? []);
    if (toolError) return invalid(toolError);
    await validateSubAgentList(context, null, null, input.subAgentIds);
    await authorizeBoundResources(context, {
      serverIds: input.serverIds,
      skillIds: input.skillIds,
      pluginIds: input.pluginBindings.map((binding) => binding.pluginId),
      runtimeEnvironmentId: input.runtimeEnvironmentId,
    });
    const envError = await validateRuntimeEnvironment(context.db, input.runtimeEnvironmentId);
    if (envError) return invalid(envError);
    return createAgent(
      {
        db: context.db,
        log: context.log,
        actor: principal.businessId,
        requestId: context.requestId,
      },
      input,
    );
  }),
  duplicate: os.duplicate.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    const source = await authorizedAgent(context, routeInput.params.id, 'agents.clone');
    await authorize(context, 'agents.create');
    const [serverIds, skillIds, pluginBindings] = await Promise.all([
      repo.getAgentServerIds(context.db, source.id),
      repo.getAgentSkillIds(context.db, source.id),
      allRepo.plugins.listAgentPluginBindingInputs(context.db, [source.id]),
    ]);
    await authorizeBoundResources(context, {
      serverIds,
      skillIds,
      pluginIds: (pluginBindings.get(source.id) ?? []).map((binding) => binding.pluginId),
      runtimeEnvironmentId: source.runtimeEnvironmentId,
    });
    try {
      const row = loadOrNotFound(
        await repo.duplicateAgent(context.db, source.id, routeInput.body, principal.businessId),
        'agent',
      );
      await auditAgent(context, 'agent.duplicated', row.id, { sourceId: source.id });
      return row;
    } catch (err) {
      rethrowConflict(err, agentSlugConflictMessage, agentReferenceConflict);
    }
  }),
  importFile: os.importFile.handler(async ({ context, input: routeInput }) => {
    const principal = requireUser(context);
    await authorize(context, 'agents.create');
    const { agent: imported, warnings } = parseAgentMd(routeInput.body.agentMd);
    const { serverIds, skillIds, subAgentIds, pluginBindings, ...rest } = imported;
    await authorizeSubAgentBindings(context, subAgentIds);
    await authorizeBoundResources(context, {
      serverIds,
      skillIds,
      pluginIds: pluginBindings.map((binding) => binding.pluginId),
    });
    try {
      const row = await repo.createAgent(
        context.db,
        toWrite(rest, principal.businessId),
        serverIds,
        skillIds,
        subAgentIds,
        pluginBindings,
      );
      await auditAgent(context, 'agent.imported', row.id, { slug: row.slug });
      return {
        agent: repo.toAgent(row, serverIds, skillIds, subAgentIds, pluginBindings),
        warnings,
      };
    } catch (err) {
      rethrowConflict(err, agentSlugConflictMessage, agentReferenceConflict);
    }
  }),
  options: os.options.handler(({ context }) => loadAgentBindingOptions(context)),
  get: os.get.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.config.read');
    return agentDetail(context.db, row);
  }),
  budget: os.budget.handler(async ({ context, input: routeInput }) => {
    const row = await authorizedAgent(context, routeInput.params.id, 'agents.config.read');
    const periodStart = utcMonthStart();
    const spentUsd = await repo.sumAgentSpendSince(context.db, row.id, periodStart);
    const monthlyBudgetUsd = row.monthlyBudgetUsd === null ? null : Number(row.monthlyBudgetUsd);
    const budgetAlertRatio = Number(row.budgetAlertRatio);
    const state =
      monthlyBudgetUsd === null
        ? 'unlimited'
        : spentUsd >= monthlyBudgetUsd
          ? 'exceeded'
          : spentUsd >= monthlyBudgetUsd * budgetAlertRatio
            ? 'alert'
            : 'ok';
    return {
      monthlyBudgetUsd,
      budgetAlertRatio,
      periodStart: periodStart.toISOString(),
      spentUsd,
      ratio: monthlyBudgetUsd === null ? null : spentUsd / monthlyBudgetUsd,
      state,
    };
  }),
  access: os.access.handler(async ({ context, input: routeInput }) => {
    const row = requireLoadedAgent(await repo.getAgent(context.db, routeInput.params.id));
    const result = await agentAccess(context, row.id);
    if (!result.permissionIds.includes('agents.read')) return notFound('agent');
    return result;
  }),
  update: os.update.handler(async ({ context, input: routeInput }) => {
    const input = routeInput.body;
    const toolError = unsupportedAllowedTool(input.allowedTools ?? []);
    if (toolError) return invalid(toolError);
    const current = requireLoadedAgent(await repo.getAgent(context.db, routeInput.params.id));
    const access = await agentAccess(context, current.id);
    if (!access.permissionIds.includes('agents.read')) return notFound('agent');
    const canReadConfig = access.permissionIds.includes('agents.config.read');
    const updatesConfig = Object.entries(input).some(
      ([key, value]) => value !== undefined && !NON_CONFIG_UPDATE_KEYS.has(key),
    );
    const updatesBindings = BINDING_UPDATE_KEYS.some((key) => input[key] !== undefined);
    if (!updatesConfig && !updatesBindings && input.enabled === undefined) {
      return invalid('请至少提供一个可修改字段');
    }
    if (updatesConfig) await authorizeAgent(context, current, 'agents.config.update');
    if (updatesBindings) await authorizeAgent(context, current, 'agents.bindings.manage');
    if (input.enabled !== undefined) await authorizeAgent(context, current, 'agents.enable');
    if (
      input.serverIds !== undefined ||
      input.skillIds !== undefined ||
      input.pluginBindings !== undefined ||
      input.runtimeEnvironmentId !== undefined
    ) {
      await authorizeBoundResources(context, {
        serverIds: input.serverIds,
        skillIds: input.skillIds,
        pluginIds: input.pluginBindings?.map((binding) => binding.pluginId),
        runtimeEnvironmentId: input.runtimeEnvironmentId,
      });
    }
    if (input.runtimeEnvironmentId !== undefined) {
      const envError = await validateRuntimeEnvironment(context.db, input.runtimeEnvironmentId);
      if (envError) return invalid(envError);
    }
    if (input.slug !== undefined && input.slug !== current.slug) {
      return invalid('slug 是工作区目录名，创建后不能修改；需要新名称请另建智能体');
    }
    if (input.subAgentIds !== undefined) {
      await validateSubAgentList(context, current.id, current.parentId, input.subAgentIds);
    }
    if (current.parentId !== null && (input.pluginBindings?.length ?? 0) > 0) {
      return invalid(SUB_AGENT_PLUGIN_BINDING_MESSAGE);
    }
    try {
      const row = requireLoadedAgent(
        !updatesConfig && !updatesBindings && input.enabled !== undefined
          ? await allRepo.agentDefinitions.setAgentEnabled(context.db, current.id, input.enabled)
          : await repo.updateAgent(
              context.db,
              routeInput.params.id,
              toAgentPatch(input),
              input.serverIds,
              input.skillIds,
              null,
              input.subAgentIds,
              input.expectedUpdatedAt === undefined ? undefined : new Date(input.expectedUpdatedAt),
              input.pluginBindings,
            ),
      );
      await auditAgent(context, 'agent.updated', row.id, input);
      return agentView(context, row, canReadConfig);
    } catch (err) {
      rethrowConflict(err, agentSlugConflictMessage, agentReferenceConflict);
    }
  }),
  publish: os.publish.handler(async ({ context, input: routeInput }) => {
    const current = await authorizedAgent(context, routeInput.params.id, 'agents.publish');
    const definition = loadOrNotFound(
      await allRepo.agentDefinitions.loadLiveDefinition(context.db, current.id),
      'agent',
    );
    await validateDefinition(context, current, definition);
    const canReadConfig = (await agentAccess(context, current.id)).permissionIds.includes(
      'agents.config.read',
    );
    const note = routeInput.body.note ?? null;
    const row = requireLoadedAgent(
      await allRepo.agentDefinitions.publishCurrent(context.db, current.id, note),
    );
    await auditAgent(context, 'agent.published', row.id, { note });
    return agentView(context, row, canReadConfig);
  }),
  offline: os.offline.handler(async ({ context, input: routeInput }) => {
    const current = await authorizedAgent(context, routeInput.params.id, 'agents.enable');
    const canReadConfig = (await agentAccess(context, current.id)).permissionIds.includes(
      'agents.config.read',
    );
    const row = requireLoadedAgent(
      await allRepo.agentDefinitions.setAgentEnabled(context.db, current.id, false),
    );
    await auditAgent(context, 'agent.offline', row.id);
    return agentView(context, row, canReadConfig);
  }),
  trial: os.trial.handler(({ context, input: routeInput }) =>
    startAgentTrial(context, routeInput.params.id, routeInput.body.prompt),
  ),
  delete: os.delete.handler(async ({ context, input: routeInput }) => {
    const current = await authorizedAgent(context, routeInput.params.id, 'agents.delete');
    if (!(await repo.softDeleteAgent(context.db, current.id))) return notFound('agent');
    await auditAgent(context, 'agent.deleted', current.id);
    return undefined;
  }),
  files: os.files.handler(async ({ context, input: routeInput }) => {
    const current = await authorizedAgent(context, routeInput.params.id, 'agents.files.read');
    if (
      current.hooksEnabled ||
      (await allRepo.hooks.listHookFiles(context.db, current.id)).length > 0
    ) {
      await authorizeObject(
        context,
        'agents.hooks.read',
        { agentId: current.id, createdBy: current.createdBy },
        OBJECT_MISSING_MESSAGE,
      );
    }
    const childIds = (await repo.listSubAgents(context.db, current.id))
      .filter((row) => row.enabled)
      .map((row) => row.id);
    const agentIds = [current.id, ...childIds];
    const [serversByAgent, skillsByAgent, pluginBindings] = await Promise.all([
      repo.getBoundServersByAgentIds(context.db, agentIds),
      repo.getBoundSkillsByAgentIds(context.db, agentIds),
      allRepo.plugins.listAgentPluginBindings(context.db, current.id),
    ]);
    await authorizeBoundResources(context, {
      serverIds: [...new Set([...serversByAgent.values()].flat().map((row) => row.id))],
      skillIds: [...new Set([...skillsByAgent.values()].flat().map((row) => row.id))],
      pluginIds: pluginBindings.map(({ plugin }) => plugin.id),
      runtimeEnvironmentId: current.runtimeEnvironmentId ?? undefined,
    });
    const files = loadOrNotFound(await renderAgentWorkspace(context, current.id), 'agent');
    if (routeInput.query.reveal === '1') context.responseHeaders.set('Cache-Control', 'no-store');
    return files;
  }),
  ...versionHandlers,
  ...subResourceHandlers,
});
