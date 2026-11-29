import { agentsContract } from '@agentport/contract/agents';
import * as core from '@agentport/core';
import { repo as allRepo, plugins as pluginsTable, schema } from '@agentport/db';
import * as sp from '@agentport/shared';
import { implement, type Router } from '@orpc/server';
import { and, eq } from 'drizzle-orm';
import * as acc from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { AppError, OBJECT_MISSING_MESSAGE } from '../../http/errors.js';
import { invalidCursor } from '../../http/pagination.js';
import { loadOrNotFound, mapCursorPage } from '../../http/route-helpers.js';
import { requireRunQueueCapacity } from '../runs/capacity.js';
import { enqueueRunOrRollback } from '../runs/enqueue.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import * as s from './shared.js';
import { subResourceHandlers } from './sub-resources.js';

const BINDING_KEYS = ['serverIds', 'skillIds', 'pluginBindings', 'subAgentIds'] as const;
const NON_CONFIG_KEYS = new Set<string>([...BINDING_KEYS, 'enabled', 'slug', 'expectedUpdatedAt']);
const DEF_PERMS = [
  'agents.config.read',
  'agents.rules.read',
  'agents.styles.read',
  'agents.workflows.read',
  'agents.hooks.read',
  'agents.memory.read',
] as const;
type AgentRow = allRepo.agents.AgentRow;

function listingAccess(ctx: RequestContext) {
  const { businessId, grants } = acc.requireUser(ctx);
  const scopes = (id: string) => grants.filter((g) => g.permissionId === id).map((g) => g.scope);
  return {
    access: { businessId, scopes: scopes('agents.read') },
    configAccess: { businessId, scopes: scopes('agents.config.read') },
  };
}

async function setArchived(ctx: RequestContext, id: string, archived: boolean) {
  const cur = await s.authorizedAgent(ctx, id, 'agents.delete');
  const op = archived ? s.repo.archiveAgent : s.repo.restoreAgent;
  const row = s.requireLoadedAgent(await op(ctx.db, cur.id));
  await s.auditAgent(ctx, archived ? 'agent.archived' : 'agent.restored', row.id);
  return s.toSummary(row);
}

const loadVersion = async (ctx: RequestContext, agentId: string, version: number) =>
  (await allRepo.agentVersions.getAgentVersion(ctx.db, agentId, version)) ??
  core.fail('NOT_FOUND', '该版本不存在，可能已被清理；请刷新版本列表');

async function loadValidatedLiveDef(ctx: RequestContext, cur: AgentRow) {
  const def = loadOrNotFound(
    await allRepo.agentDefinitions.loadLiveDefinition(ctx.db, cur.id),
    'agent',
  );
  await s.validateDefinition(ctx, cur, def);
  return def;
}

function toVersionDef(def: sp.AgentDefinition): sp.AgentDefinition {
  const mask = (v: unknown) => (typeof v === 'string' ? sp.maskUrlCredentials(v) : '');
  const cfg = (kind: string, c: Record<string, unknown>): Record<string, unknown> => {
    if (kind === 'stdio') return { command: c.command ?? '', args: c.args ?? [] };
    if (kind === 'http') return { url: mask(c.url) };
    if (kind === 'generated') return { baseUrl: mask(c.baseUrl) };
    if (kind === 'knowledge') return { knowledgeBaseId: c.knowledgeBaseId ?? '' };
    return kind === 'data_domain' ? { dataDomainId: c.dataDomainId ?? '' } : {};
  };
  return {
    ...def,
    resources: {
      ...def.resources,
      servers: def.resources.servers.map(({ secretsEncrypted: _, config, ...r }) => ({
        ...r,
        config: cfg(r.kind, config),
      })),
    },
  };
}

async function createAgentRow(
  ctx: RequestContext,
  data: s.AgentConfigInput & {
    slug: string;
    serverIds: string[];
    skillIds: string[];
    subAgentIds: string[];
    pluginBindings: sp.Agent['pluginBindings'];
  },
  action: 'agent.created' | 'agent.imported',
  auditPayload: (row: AgentRow) => unknown,
) {
  const actor = acc.requireUser(ctx).businessId;
  const { serverIds, skillIds, subAgentIds, pluginBindings, ...rest } = data;
  return s.withAgentConflict(async () => {
    const write = s.toWrite(rest, actor);
    const row = await s.repo.createAgent(
      ctx.db,
      write,
      serverIds,
      skillIds,
      subAgentIds,
      pluginBindings,
    );
    await s.auditAgent(ctx, action, row.id, auditPayload(row));
    return s.repo.toAgent(row, serverIds, skillIds, subAgentIds, pluginBindings);
  });
}

const onAgent =
  <I extends { params: { id: string } }, O>(
    perm: sp.PermissionId | sp.PermissionId[],
    fn: (ctx: RequestContext, row: AgentRow, input: I) => O,
  ) =>
  async ({ context: c, input: i }: { context: RequestContext; input: I }): Promise<Awaited<O>> =>
    await fn(c, await s.authorizedAgent(c, i.params.id, perm), i);

const os = implement(agentsContract).$context<RequestContext>();

export const agentsRouter: Router<typeof agentsContract, RequestContext> = os.router({
  list: os.list.handler(async ({ context, input }) => {
    const { cursor } = input.query;
    const anchor = cursor === undefined ? undefined : sp.decodeCursor(cursor, 2);
    if (
      cursor !== undefined &&
      (!anchor || anchor[1] === undefined || anchor.some((p) => p.includes('\0')))
    )
      return invalidCursor();
    const cur = anchor == null ? {} : { cursor: anchor[1], cursorSort: anchor[0] };
    const page = await s.repo.listAgents(context.db, {
      ...input.query,
      ...cur,
      ...listingAccess(context),
    });
    return mapCursorPage(page, s.toListSummary);
  }),
  reference: os.reference.handler(async ({ context }) => {
    const { access, configAccess } = listingAccess(context);
    const { items, truncated } = await s.repo.listAgentReference(context.db, access, configAccess);
    return { items: items.map(s.toListSummary), truncated };
  }),
  tags: os.tags.handler(async ({ context }) => ({
    items: await s.repo.listAgentTags(context.db, acc.accessFilter(context, 'agents.read')),
  })),
  favorite: os.favorite.handler(
    onAgent('agents.use', async (c, row, { body }) => ({
      favorite: await s.repo.setAgentFavorite(
        c.db,
        acc.requireUser(c).businessId,
        row.id,
        body.favorite,
      ),
    })),
  ),
  archive: os.archive.handler(({ context, input }) => setArchived(context, input.params.id, true)),
  restore: os.restore.handler(({ context, input }) => setArchived(context, input.params.id, false)),
  create: os.create.handler(async ({ context, input: { body: input } }) => {
    await acc.authorize(context, 'agents.create');
    await s.checkAgentConfig(context, null, null, input);
    return createAgentRow(context, input, 'agent.created', () => input);
  }),
  duplicate: os.duplicate.handler(
    onAgent('agents.clone', async (c, source, { body }) => {
      const actor = acc.requireUser(c).businessId;
      await acc.authorize(c, 'agents.create');
      const [serverIds, skillIds, pluginBindings] = await Promise.all([
        s.repo.getAgentServerIds(c.db, source.id),
        s.repo.getAgentSkillIds(c.db, source.id),
        allRepo.plugins.listAgentPluginBindingInputs(c.db, [source.id]),
      ]);
      const pluginIds = (pluginBindings.get(source.id) ?? []).map((b) => b.pluginId);
      const envId = source.runtimeEnvironmentId;
      await s.authorizeBoundResources(c, {
        serverIds,
        skillIds,
        pluginIds,
        runtimeEnvironmentId: envId,
      });
      return s.withAgentConflict(async () => {
        const row = loadOrNotFound(
          await s.repo.duplicateAgent(c.db, source.id, body, actor),
          'agent',
        );
        await s.auditAgent(c, 'agent.duplicated', row.id, { sourceId: source.id });
        return row;
      });
    }),
  ),
  importFile: os.importFile.handler(async ({ context, input: { body } }) => {
    await acc.authorize(context, 'agents.create');
    const { agent: imported, warnings } = core.parseAgentMd(body.agentMd);
    await s.authorizeSubAgentBindings(context, imported.subAgentIds);
    const pluginIds = imported.pluginBindings.map((b) => b.pluginId);
    await s.authorizeBoundResources(context, {
      serverIds: imported.serverIds,
      skillIds: imported.skillIds,
      pluginIds,
    });
    return {
      agent: await createAgentRow(context, imported, 'agent.imported', (r) => ({ slug: r.slug })),
      warnings,
    };
  }),
  options: os.options.handler(async ({ context: ctx }) => {
    if (!acc.requireUser(ctx).grants.some((g) => g.permissionId === 'agents.bindings.manage'))
      core.fail('FORBIDDEN', '没有管理专家资源绑定的权限');
    const [srvAcc, sklAcc, plgAcc, envAcc] = await Promise.all([
      acc.resourceAccessFilter(ctx, 'servers.read', 'server', 'read'),
      acc.resourceAccessFilter(ctx, 'skills.read', 'skill', 'read'),
      acc.resourceAccessFilter(ctx, 'plugins.read', 'plugin', 'read'),
      acc.resourceAccessFilter(ctx, 'runtime_environments.read', 'runtime_environment', 'read'),
    ]);
    const w = allRepo.access.resourceScopeWhere;
    const { servers: ts, skills: tk, runtimeEnvironments: te } = schema;
    const { db } = ctx;
    const [servers, skills, plugins, environments] = await Promise.all([
      db
        .select({ id: ts.id, name: ts.name, kind: ts.kind })
        .from(ts)
        .where(w(srvAcc, ts.id, ts.ownerBusinessId))
        .orderBy(ts.name),
      db
        .select({ id: tk.id, slug: tk.slug, name: tk.name, description: tk.description })
        .from(tk)
        .where(and(w(sklAcc, tk.id, tk.ownerBusinessId), eq(tk.status, 'published')))
        .orderBy(tk.name),
      db
        .select({ id: pluginsTable.id, slug: pluginsTable.slug, name: pluginsTable.name })
        .from(pluginsTable)
        .where(w(plgAcc, pluginsTable.id, pluginsTable.ownerBusinessId))
        .orderBy(pluginsTable.name),
      db
        .select({ id: te.id, name: te.name, onlineVersionId: te.onlineVersionId })
        .from(te)
        .where(w(envAcc, te.id, te.ownerBusinessId))
        .orderBy(te.name),
    ]);
    return {
      servers,
      skills,
      plugins,
      runtimeEnvironments: environments.map((r) => ({
        id: r.id,
        name: r.name,
        hasOnlineVersion: r.onlineVersionId !== null,
      })),
    };
  }),
  get: os.get.handler(onAgent('agents.config.read', (c, row) => s.agentDetail(c.db, row))),
  budget: os.budget.handler(
    onAgent('agents.config.read', async (c, row) => {
      const periodStart = sp.utcMonthStart();
      const spentUsd = await s.repo.sumAgentSpendSince(c.db, row.id, periodStart);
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
  ),
  access: os.access.handler(async ({ context, input: { params } }) => {
    const row = s.requireLoadedAgent(await s.repo.getAgent(context.db, params.id));
    const result = await acc.agentAccess(context, row.id);
    return result.permissionIds.includes('agents.read') ? result : core.notFound('agent');
  }),
  update: os.update.handler(async ({ context, input: { params, body: input } }) => {
    const cur = s.requireLoadedAgent(await s.repo.getAgent(context.db, params.id));
    const access = await acc.agentAccess(context, cur.id);
    if (!access.permissionIds.includes('agents.read')) return core.notFound('agent');
    const canRead = access.permissionIds.includes('agents.config.read');
    const updatesCfg = Object.entries(input).some(
      ([k, v]) => v !== undefined && !NON_CONFIG_KEYS.has(k),
    );
    const updatesBind = BINDING_KEYS.some((k) => input[k] !== undefined);
    if (!updatesCfg && !updatesBind && input.enabled === undefined)
      return s.invalid('请至少提供一个可修改字段');
    if (updatesCfg) await s.authorizeAgent(context, cur, 'agents.config.update');
    if (updatesBind) await s.authorizeAgent(context, cur, 'agents.bindings.manage');
    if (input.enabled !== undefined) await s.authorizeAgent(context, cur, 'agents.enable');
    if (input.slug !== undefined && input.slug !== cur.slug)
      return s.invalid('slug 是工作区目录名，创建后不能修改；需要新名称请另建智能体');
    if (cur.parentId !== null && (input.pluginBindings?.length ?? 0) > 0)
      return s.invalid(sp.SUB_AGENT_PLUGIN_BINDING_MESSAGE);
    await s.checkAgentConfig(context, cur.id, cur.parentId, input);
    return s.withAgentConflict(async () => {
      const exp =
        input.expectedUpdatedAt === undefined ? undefined : new Date(input.expectedUpdatedAt);
      const updated =
        !updatesCfg && !updatesBind && input.enabled !== undefined
          ? await allRepo.agentDefinitions.setAgentEnabled(context.db, cur.id, input.enabled)
          : await s.repo.updateAgent(
              context.db,
              params.id,
              s.toAgentPatch(input),
              input.serverIds,
              input.skillIds,
              null,
              input.subAgentIds,
              exp,
              input.pluginBindings,
            );
      const row = s.requireLoadedAgent(updated);
      await s.auditAgent(context, 'agent.updated', row.id, input);
      return s.agentView(context, row, canRead);
    });
  }),
  publish: os.publish.handler(
    onAgent('agents.publish', async (c, cur, { body }) => {
      await loadValidatedLiveDef(c, cur);
      const note = body.note ?? null;
      const row = s.requireLoadedAgent(
        await allRepo.agentDefinitions.publishCurrent(c.db, cur.id, note),
      );
      await s.auditAgent(c, 'agent.published', row.id, { note });
      return s.agentViewFor(c, row);
    }),
  ),
  offline: os.offline.handler(
    onAgent('agents.enable', async (c, cur) => {
      const row = s.requireLoadedAgent(
        await allRepo.agentDefinitions.setAgentEnabled(c.db, cur.id, false),
      );
      await s.auditAgent(c, 'agent.offline', row.id);
      return s.agentViewFor(c, row);
    }),
  ),
  trial: os.trial.handler(
    onAgent(['agents.config.update', 'agents.read', 'agents.use'], async (c, cur, { body }) => {
      const actor = acc.requireUser(c).businessId;
      const def = await loadValidatedLiveDef(c, cur);
      await requireRunQueueCapacity();
      const policy = await enforceContentPolicy({
        db: c.db,
        log: c.log,
        requestId: c.requestId,
        actor,
        anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL,
        agentId: cur.id,
        origin: 'trial',
        sourceKind: 'run_prompt',
        sourceId: c.requestId,
        texts: [body.prompt],
        payload: ([text]) => ({ data: text, binding: { prompt: body.prompt } }),
      });
      const prompt = policy.payload;
      const ver = cur.publishedVersion === null ? {} : { agentVersion: cur.publishedVersion };
      const pe = policy.eventId === null ? {} : { policyEventId: policy.eventId };
      const pa = policy.approvalId === null ? {} : { consumePolicyApprovalId: policy.approvalId };
      const { run, conversationId } = await allRepo.chat.admitChatRun(c.db, {
        agentId: cur.id,
        message: prompt,
        title: `试跑: ${prompt.slice(0, 60)}`,
        trigger: 'chat',
        subject: { kind: 'user', businessId: actor },
        definitionSnapshot: def,
        allowDisabled: true,
        ...ver,
        ...pe,
        ...pa,
      });
      const job = {
        runId: run.id,
        agentId: cur.id,
        conversationId,
        prompt,
        requestId: c.requestId,
      };
      await enqueueRunOrRollback(c, job, {
        cleanupMessage: 'trial enqueue failure cleanup failed',
      });
      await s.auditAgent(c, 'agent.trial.started', cur.id, { runId: run.id, conversationId });
      return { runId: run.id, conversationId };
    }),
  ),
  delete: os.delete.handler(
    onAgent('agents.delete', async (c, cur) => {
      if (!(await s.repo.softDeleteAgent(c.db, cur.id))) return core.notFound('agent');
      await s.auditAgent(c, 'agent.deleted', cur.id);
    }),
  ),
  files: os.files.handler(
    onAgent('agents.files.read', async (c, cur, { query }) => {
      if (cur.hooksEnabled || (await allRepo.hooks.listHookFiles(c.db, cur.id)).length > 0)
        await acc.authorizeObject(
          c,
          'agents.hooks.read',
          { agentId: cur.id, createdBy: cur.createdBy },
          OBJECT_MISSING_MESSAGE,
        );
      const childIds = (await s.repo.listSubAgents(c.db, cur.id))
        .filter((r) => r.enabled)
        .map((r) => r.id);
      const ids = [cur.id, ...childIds];
      const [serversByAgent, skillsByAgent, pluginBindings] = await Promise.all([
        s.repo.getBoundServersByAgentIds(c.db, ids),
        s.repo.getBoundSkillsByAgentIds(c.db, ids),
        allRepo.plugins.listAgentPluginBindings(c.db, cur.id),
      ]);
      await s.authorizeBoundResources(c, {
        serverIds: [...new Set([...serversByAgent.values()].flat().map((r) => r.id))],
        skillIds: [...new Set([...skillsByAgent.values()].flat().map((r) => r.id))],
        pluginIds: pluginBindings.map(({ plugin }) => plugin.id),
        runtimeEnvironmentId: cur.runtimeEnvironmentId ?? undefined,
      });
      const files = loadOrNotFound(await s.renderAgentWorkspace(c, cur.id), 'agent');
      if (query.reveal === '1') c.responseHeaders.set('Cache-Control', 'no-store');
      return files;
    }),
  ),
  versions: os.versions.handler(
    onAgent('agents.versions.read', (c, cur) =>
      allRepo.agentVersions.listAgentVersions(c.db, cur.id),
    ),
  ),
  version: os.version.handler(
    onAgent('agents.versions.read', async (c, cur, { params }) => {
      const row = await loadVersion(c, cur.id, params.version);
      const allowed =
        row.definition === null ? null : new Set((await acc.agentAccess(c, cur.id)).permissionIds);
      const canRead = allowed !== null && DEF_PERMS.every((id) => allowed.has(id));
      let definitionState: 'available' | 'forbidden' | 'legacy' =
        row.definition === null ? 'legacy' : canRead ? 'available' : 'forbidden';
      if (definitionState === 'available' && row.definition) {
        try {
          await s.authorizeDefinitionResources(c, row.definition.resources);
        } catch (err) {
          if (!(err instanceof AppError)) throw err;
          definitionState = 'forbidden';
        }
      }
      const def =
        definitionState === 'available' && row.definition ? toVersionDef(row.definition) : null;
      return {
        version: row.version,
        snapshot: { ...row.snapshot, isDefault: cur.isDefault },
        definition: def,
        definitionState,
        createdAt: row.createdAt.toISOString(),
      };
    }),
  ),
  rollback: os.rollback.handler(
    onAgent(['agents.versions.restore', 'agents.publish'], async (c, cur, { body }) => {
      const target = await loadVersion(c, cur.id, body.version);
      const note = `rollback to v${target.version}`;
      if (target.definition) {
        await s.authorizeDefinitionResources(c, target.definition.resources);
        await s.validateDefinition(c, cur, target.definition);
        const def = target.definition as sp.AgentDefinition;
        const row = await s.withAgentConflict(async () =>
          s.requireLoadedAgent(
            await allRepo.agentDefinitions.publishDefinition(c.db, cur.id, def, note),
          ),
        );
        await s.auditAgent(c, 'agent.rolled_back', row.id, { version: target.version });
        return s.agentViewFor(c, row);
      }
      const snap = target.snapshot;
      await s.checkAgentConfig(c, cur.id, cur.parentId, {
        ...snap,
        subAgentIds: snap.subAgentIds as string[] | undefined,
        runtimeEnvironmentId: snap.runtimeEnvironmentId ?? null,
      });
      const monthlyBudgetUsd =
        'monthlyBudgetUsd' in snap
          ? snap.monthlyBudgetUsd
          : cur.monthlyBudgetUsd === null
            ? null
            : Number(cur.monthlyBudgetUsd);
      const budgetAlertRatio =
        'budgetAlertRatio' in snap ? snap.budgetAlertRatio : Number(cur.budgetAlertRatio);
      const write = {
        slug: cur.slug,
        ...s.toAgentConfigValues({
          ...snap,
          role: sp.AGENT_ROLES.some((r) => r === snap.role) ? snap.role : cur.role,
          uiFormat: snap.uiFormat ?? 'markdown',
          runtimeEnvironmentId: snap.runtimeEnvironmentId ?? null,
          monthlyBudgetUsd,
          budgetAlertRatio,
        }),
        enabled: true,
      };
      return s.withAgentConflict(async () => {
        const pb = (snap as { pluginBindings?: sp.Agent['pluginBindings'] }).pluginBindings;
        const row = await allRepo.agentVersions.retryOnVersionConflict(() =>
          c.db.transaction(async (tx) => {
            const up = await s.repo.updateAgentTx(
              tx,
              cur.id,
              write,
              snap.serverIds,
              snap.skillIds,
              note,
              snap.subAgentIds,
              undefined,
              pb,
            );
            return up ? allRepo.agentDefinitions.markLatestPublishedTx(tx, cur.id) : null;
          }),
        );
        if (!row) return core.notFound('agent');
        await s.auditAgent(c, 'agent.rolled_back', row.id, { version: target.version });
        return s.agentViewFor(c, row);
      });
    }),
  ),
  ...subResourceHandlers,
});
