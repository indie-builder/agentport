import { repo as allRepo, plugins as pluginsTable, schema } from '@agentport/db';
import { and, eq } from 'drizzle-orm';
import { requireUser, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { AppError } from '../../http/errors.js';
import { loadOrNotFound } from '../../http/route-helpers.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { authorizedAgent } from './access.js';
import { auditAgent, validateDefinition } from './shared.js';

export async function loadAgentBindingOptions(context: RequestContext) {
  const principal = requireUser(context);
  if (!principal.grants.some((grant) => grant.permissionId === 'agents.bindings.manage')) {
    throw new AppError('FORBIDDEN', '没有管理专家资源绑定的权限');
  }
  const [serverAccess, skillAccess, pluginAccess, environmentAccess] = await Promise.all([
    resourceAccessFilter(context, 'servers.read', 'server', 'read'),
    resourceAccessFilter(context, 'skills.read', 'skill', 'read'),
    resourceAccessFilter(context, 'plugins.read', 'plugin', 'read'),
    resourceAccessFilter(context, 'runtime_environments.read', 'runtime_environment', 'read'),
  ]);
  const [servers, skills, plugins, environments] = await Promise.all([
    context.db
      .select({ id: schema.servers.id, name: schema.servers.name, kind: schema.servers.kind })
      .from(schema.servers)
      .where(
        allRepo.access.resourceScopeWhere(
          serverAccess,
          schema.servers.id,
          schema.servers.ownerBusinessId,
        ),
      )
      .orderBy(schema.servers.name),
    context.db
      .select({
        id: schema.skills.id,
        slug: schema.skills.slug,
        name: schema.skills.name,
        description: schema.skills.description,
      })
      .from(schema.skills)
      .where(
        and(
          allRepo.access.resourceScopeWhere(
            skillAccess,
            schema.skills.id,
            schema.skills.ownerBusinessId,
          ),
          eq(schema.skills.status, 'published'),
        ),
      )
      .orderBy(schema.skills.name),
    context.db
      .select({ id: pluginsTable.id, slug: pluginsTable.slug, name: pluginsTable.name })
      .from(pluginsTable)
      .where(
        allRepo.access.resourceScopeWhere(
          pluginAccess,
          pluginsTable.id,
          pluginsTable.ownerBusinessId,
        ),
      )
      .orderBy(pluginsTable.name),
    context.db
      .select({
        id: schema.runtimeEnvironments.id,
        name: schema.runtimeEnvironments.name,
        onlineVersionId: schema.runtimeEnvironments.onlineVersionId,
      })
      .from(schema.runtimeEnvironments)
      .where(
        allRepo.access.resourceScopeWhere(
          environmentAccess,
          schema.runtimeEnvironments.id,
          schema.runtimeEnvironments.ownerBusinessId,
        ),
      )
      .orderBy(schema.runtimeEnvironments.name),
  ]);
  return {
    servers,
    skills,
    plugins,
    runtimeEnvironments: environments.map((row) => ({
      id: row.id,
      name: row.name,
      hasOnlineVersion: row.onlineVersionId !== null,
    })),
  };
}

export async function startAgentTrial(
  context: RequestContext,
  agentId: string,
  submittedPrompt: string,
) {
  const principal = requireUser(context);
  const current = await authorizedAgent(context, agentId, [
    'agents.config.update',
    'agents.read',
    'agents.use',
  ]);
  const definition = loadOrNotFound(
    await allRepo.agentDefinitions.loadLiveDefinition(context.db, current.id),
    'agent',
  );
  await validateDefinition(context, current, definition);
  await requireRunQueueCapacity();
  const policyDecision = await enforceContentPolicy({
    db: context.db,
    log: context.log,
    requestId: context.requestId,
    actor: principal.businessId,
    anthropicBaseUrl: context.config.ANTHROPIC_BASE_URL,
    agentId: current.id,
    origin: 'trial',
    sourceKind: 'run_prompt',
    sourceId: context.requestId,
    texts: [submittedPrompt],
    payload: ([text]) => ({ data: text, binding: { prompt: submittedPrompt } }),
  });
  const prompt = policyDecision.payload;
  const { run, conversationId } = await allRepo.chat.admitChatRun(context.db, {
    agentId: current.id,
    message: prompt,
    title: `试跑: ${prompt.slice(0, 60)}`,
    trigger: 'chat',
    subject: { kind: 'user', businessId: principal.businessId },
    ...(current.publishedVersion === null ? {} : { agentVersion: current.publishedVersion }),
    definitionSnapshot: definition,
    allowDisabled: true,
    ...(policyDecision.eventId === null ? {} : { policyEventId: policyDecision.eventId }),
    ...(policyDecision.approvalId === null
      ? {}
      : { consumePolicyApprovalId: policyDecision.approvalId }),
  });
  await enqueueRunOrRollback(
    context,
    {
      runId: run.id,
      agentId: current.id,
      conversationId,
      prompt,
      requestId: context.requestId,
    },
    { cleanupMessage: 'trial enqueue failure cleanup failed' },
  );
  await auditAgent(context, 'agent.trial.started', current.id, { runId: run.id, conversationId });
  return { runId: run.id, conversationId };
}
