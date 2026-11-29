import { agentsContract } from '@agentport/contract/agents';
import { fail } from '@agentport/core';
import { repo as allRepo } from '@agentport/db';
import { implement } from '@orpc/server';
import { agentAccess, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { AppError, rethrowConflict } from '../../http/errors.js';
import { authorizedAgent } from './access.js';
import {
  agentView,
  auditAgent,
  authorizeDefinitionResources,
  invalid,
  requireLoadedAgent,
  validateDefinition,
  validateSubAgentList,
} from './shared.js';
import {
  agentReferenceConflict,
  agentSlugConflictMessage,
  authorizeBoundResources,
  restoreAgentVersion,
  toVersionDefinition,
  validateRuntimeEnvironment,
} from './use-cases.js';
import { unsupportedAllowedTool } from './write.js';

const DEFINITION_PERMISSIONS = [
  'agents.config.read',
  'agents.rules.read',
  'agents.styles.read',
  'agents.workflows.read',
  'agents.hooks.read',
  'agents.memory.read',
] as const;

const VERSION_NOT_FOUND_MESSAGE = '该版本不存在，可能已被清理；请刷新版本列表';

async function loadAgentVersion(context: RequestContext, agentId: string, version: number) {
  const row = await allRepo.agentVersions.getAgentVersion(context.db, agentId, version);
  return row ?? fail('NOT_FOUND', VERSION_NOT_FOUND_MESSAGE);
}

const os = implement(agentsContract).$context<RequestContext>();

export const versionHandlers = {
  versions: os.versions.handler(async ({ context, input: routeInput }) => {
    const current = await authorizedAgent(context, routeInput.params.id, 'agents.versions.read');
    return allRepo.agentVersions.listAgentVersions(context.db, current.id);
  }),
  version: os.version.handler(async ({ context, input: routeInput }) => {
    const current = await authorizedAgent(context, routeInput.params.id, 'agents.versions.read');
    const row = await loadAgentVersion(context, current.id, routeInput.params.version);
    const allowed =
      row.definition === null
        ? null
        : new Set((await agentAccess(context, current.id)).permissionIds);
    const canReadDefinition =
      allowed !== null && DEFINITION_PERMISSIONS.every((id) => allowed.has(id));
    let definitionState: 'available' | 'forbidden' | 'legacy' =
      row.definition === null ? 'legacy' : canReadDefinition ? 'available' : 'forbidden';
    if (definitionState === 'available' && row.definition) {
      try {
        await authorizeDefinitionResources(context, row.definition.resources);
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        definitionState = 'forbidden';
      }
    }
    return {
      version: row.version,
      snapshot: { ...row.snapshot, isDefault: current.isDefault },
      definition:
        definitionState === 'available' && row.definition
          ? toVersionDefinition(row.definition)
          : null,
      definitionState,
      createdAt: row.createdAt.toISOString(),
    };
  }),
  rollback: os.rollback.handler(async ({ context, input: routeInput }) => {
    const current = await authorizedAgent(context, routeInput.params.id, [
      'agents.versions.restore',
      'agents.publish',
    ]);
    const canReadConfig = (await agentAccess(context, current.id)).permissionIds.includes(
      'agents.config.read',
    );
    const target = await loadAgentVersion(context, current.id, routeInput.body.version);
    if (target.definition) {
      await authorizeDefinitionResources(context, target.definition.resources);
      await validateDefinition(context, current, target.definition);
      const row = requireLoadedAgent(
        await allRepo.agentDefinitions
          .publishDefinition(
            context.db,
            current.id,
            target.definition,
            `rollback to v${target.version}`,
          )
          .catch((err) => rethrowConflict(err, agentSlugConflictMessage, agentReferenceConflict)),
      );
      await auditAgent(context, 'agent.rolled_back', row.id, { version: target.version });
      return agentView(context, row, canReadConfig);
    }
    const snapshot = target.snapshot;
    await authorizeBoundResources(context, {
      serverIds: snapshot.serverIds ?? [],
      skillIds: snapshot.skillIds ?? [],
      pluginIds: (snapshot.pluginBindings ?? []).map((binding) => binding.pluginId),
      runtimeEnvironmentId: snapshot.runtimeEnvironmentId,
    });
    const envError = await validateRuntimeEnvironment(
      context.db,
      snapshot.runtimeEnvironmentId ?? null,
    );
    if (envError) return invalid(envError);
    const toolError = unsupportedAllowedTool(snapshot.allowedTools);
    if (toolError) return invalid(toolError);
    if (snapshot.subAgentIds !== undefined) {
      await validateSubAgentList(
        context,
        current.id,
        current.parentId,
        snapshot.subAgentIds as string[],
      );
    }
    const row = await restoreAgentVersion(
      {
        db: context.db,
        log: context.log,
        actor: requireUser(context).businessId,
        requestId: context.requestId,
      },
      current,
      target,
    );
    return agentView(context, row, canReadConfig);
  }),
};
