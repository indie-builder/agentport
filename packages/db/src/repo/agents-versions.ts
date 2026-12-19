import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, or, sql } from 'drizzle-orm';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import {
  agCrud,
  type AgentRow,
  type Def,
  getAgentSubAgentIds,
  getBoundServersByAgentIds,
  getBoundSkills,
  idsOf,
  iso,
  isoDates,
  isoTs,
  listAgentIdsWithWorkflows,
  listSubAgents,
  loadAgentFiles,
  now,
  replaceAgentFiles,
  syncBindings,
  toAgent,
  ts,
} from './agents-files.js';
import * as C from './crud.js';
import * as Srv from './servers.js';

const { agents: ag, agentPlugins: apl, agentRuns: ar, agentVersions: av, apiTools: at, plugins: pl } = S;
const { runtimeEnvironments: rte } = S;

// ── Versions ──
async function insertAgentVersion(tx: Transaction, agentId: string, def: Def, note: string | null = null) {
  const version = sql`(select coalesce(max(${av.version}), 0) + 1 from ${av} where ${av.agentId} = ${agentId})`;
  const vals = { id: newId('agentVersion'), agentId, version, definition: def, note };
  const rows = await tx.insert(av).values(vals).returning({ version: av.version });
  return C.mustFirst(rows, 'agent version insert').version;
}
export async function retryOnVersionConflict<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (e) {
      if (!C.isPgConstraint(e, ['23505'], 'agent_versions_agent_version_idx')) throw e;
      if (attempt >= 4) fail('CONFLICT', 'agent version conflict, retry later', { retryable: true });
    }
  }
}
export async function listAgentVersions(db: Database, agentId: string) {
  const cols = C.pickCols(av, 'id', 'version', 'note', 'createdAt');
  const rows = await db.select(cols).from(av).where(eq(av.agentId, agentId)).orderBy(desc(av.version));
  return rows.map((r) => ({ ...r, createdAt: ts(r.createdAt) }));
}
export async function latestAgentVersion(db: DbHandle, agentId: string) {
  const max = sql<number | null>`max(${av.version})`;
  const [r] = await db.select({ max }).from(av).where(eq(av.agentId, agentId));
  return r?.max ?? null;
}
export const getAgentVersion = (db: DbHandle, agentId: string, version: number) =>
  C.getOne(db, av, eq(av.agentId, agentId), eq(av.version, version));

const markPublished = (tx: Transaction, id: string, publishedVersion: number | null, enable = false) => {
  const t = now();
  return agCrud.update(tx, id, {
    publishedVersion,
    publishedAt: t,
    ...(enable ? { enabled: true, updatedAt: t } : {}),
  });
};
export const publishVer = async (tx: Transaction, id: string, def: Def, note: string | null = null, en = false) =>
  markPublished(tx, id, await insertAgentVersion(tx, id, def, note), en);
type PubOpts = { note?: string | null; enable?: boolean; validate?: boolean; resources?: Def['resources'] };
export async function snapshotAndPublish(tx: Transaction, id: string, opts: PubOpts = {}) {
  const def = await loadLiveDefinition(tx, id);
  if (!def) return null;
  if (opts.resources) def.resources = opts.resources;
  if (opts.validate) await assertDefinitionResources(tx, def);
  return publishVer(tx, id, def, opts.note ?? null, opts.enable);
}

function checkUniqueSnap<T, K extends keyof T>(items: T[], key: K, snapOf: (x: T) => unknown, msgOf: (x: T) => string) {
  const seen = new Map<unknown, unknown>();
  for (const item of items) {
    const [k, snap] = [item[key], snapOf(item)];
    if (seen.has(k) && !Bun.deepEquals(seen.get(k), snap, true)) fail('INVALID_INPUT', msgOf(item));
    seen.set(k, snap);
  }
}
export async function assertDefinitionResources(db: DbHandle | Transaction, def: Def): Promise<void> {
  if (def.agent.parentId !== null || def.resources.subAgents.length === 0) return;
  const children = await Promise.all(
    def.resources.subAgents.map(async ({ id, name, publishedVersion }) => {
      if (publishedVersion === null)
        fail('INVALID_INPUT', `子智能体「${name}」尚未发布，无法固定版本；请先发布子智能体`);
      const ver = await getAgentVersion(db, id, publishedVersion);
      if (!ver) fail('INVALID_INPUT', `子智能体「${name}」的发布版本不存在；请重新发布子智能体`);
      return ver.definition;
    }),
  );
  const res = [def, ...children].map((i) => i.resources);
  const servers = res.flatMap((i) => i.servers);
  const skills = res.flatMap((i) => i.skills);
  const srvSnap = (x: (typeof servers)[number]) => ({
    ...C.pickCols(x, 'name', 'kind', 'config', 'secretsEncrypted'),
    tools: [...(x.tools ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
  });
  const skSnap = (s: (typeof skills)[number]) => ({
    ...C.pickCols(s, 'name', 'description', 'body', 'license', 'compatibility', 'metadata'),
    files: s.files.map(({ path, content }) => ({ path, content })).sort((a, b) => a.path.localeCompare(b.path)),
  });
  const msg = (b: string) => `父子专家共享的${b}；请重新发布相关专家后再发布`;
  const clashMsg = (s: (typeof servers)[number]) =>
    `父子专家共享的 MCP Server 名称「${s.name}」对应不同资源；请重新命名或重新发布相关专家后再发布`;
  checkUniqueSnap(servers, 'name', (s) => s.id, clashMsg);
  checkUniqueSnap(servers, 'id', srvSnap, (s) => msg(` MCP Server「${s.name}」快照内容不一致`));
  checkUniqueSnap(skills, 'slug', skSnap, (s) => msg(`技能「${s.slug}」内容不一致`));
}

// ── Sub-Agent Locks & Idle Guards ──
export async function lockSubAgentBindings(
  tx: Transaction,
  selfId: string | null,
  subAgentIds: string[],
): Promise<void> {
  await C.lockAgentBindings(tx);
  if (new Set(subAgentIds).size !== subAgentIds.length) fail('INVALID_INPUT', SH.SUB_AGENT_DUPLICATE_MESSAGE);
  if (selfId !== null && subAgentIds.includes(selfId)) fail('INVALID_INPUT', SH.SUB_AGENT_SELF_MESSAGE);
  if (!subAgentIds.length) return;
  if (selfId !== null && (await agCrud.get(tx, selfId))?.parentId != null) {
    fail('INVALID_INPUT', 'a sub-agent cannot have its own sub-agents');
  }
  const cols = C.pickCols(ag, 'id', 'name', 'parentId');
  const rows = await tx.select(cols).from(ag).where(inArray(ag.id, subAgentIds));
  if (rows.length !== subAgentIds.length) fail('INVALID_INPUT', SH.SUB_AGENT_MISSING_MESSAGE);
  const nameOf = (id: string | null | undefined) => rows.find((c) => c.id === id)?.name ?? id;
  const taken = rows.find((r) => r.parentId !== null && r.parentId !== selfId);
  if (taken) fail('INVALID_INPUT', `「${taken.name}」已经是其他智能体的子智能体；只支持一层委派`);
  const [nested, bound, wfIds] = await Promise.all([
    C.val(tx, ag, ag.parentId, inArray(ag.parentId, subAgentIds)),
    C.val(tx, apl, apl.agentId, inArray(apl.agentId, subAgentIds)),
    listAgentIdsWithWorkflows(tx, subAgentIds),
  ]);
  if (nested) fail('INVALID_INPUT', `「${nameOf(nested)}」自己还有子智能体；只支持一层委派，请先解除它的子智能体`);
  if (bound) fail('INVALID_INPUT', `「${nameOf(bound)}」绑定了插件；插件只在会话级加载，请先解除它的插件绑定`);
  if (wfIds.size) {
    const wfName = nameOf(subAgentIds.find((x) => wfIds.has(x)));
    fail('INVALID_INPUT', `「${wfName}」已有工作流；工作流是 project 级能力，请先删除它的工作流再设为子智能体`);
  }
}

export async function hasActiveRunUsingAgents(db: DbHandle, agentIds: string[]): Promise<boolean> {
  if (!agentIds.length) return false;
  const liveIds = await C.pluck(db, ag, ag.id, { where: [inArray(ag.id, agentIds), eq(ag.enabled, true)] });
  const subMatch = liveIds.map(
    (id) =>
      sql`coalesce(${ar.definitionSnapshot}, ${av.definition})->'resources'->'subAgents' @> jsonb_build_array(jsonb_build_object('id', ${id}::text))`,
  );
  const joinOn = and(eq(av.agentId, ar.agentId), eq(av.version, ar.agentVersion));
  const cond = and(
    inArray(ar.status, [...SH.ACTIVE_RUN_STATUSES]),
    ne(ar.trigger, 'review'),
    or(inArray(ar.agentId, agentIds), ...subMatch),
  );
  const [active] = await db.select({ id: ar.id }).from(ar).leftJoin(av, joinOn).where(cond).limit(1);
  return active !== undefined;
}
export async function assertAgentsIdle(db: DbHandle, agentIds: string[]) {
  if (await hasActiveRunUsingAgents(db, agentIds)) {
    fail('CONFLICT', '智能体或其委派关系中仍有运行未结束，请等待完成或取消后再修改');
  }
}
export const assertAgentWithParentIdle = (db: DbHandle, a: { id: string; parentId: string | null }) =>
  assertAgentsIdle(db, a.parentId === null ? [a.id] : [a.id, a.parentId]);
export async function assertSubAgentChangeIdle(tx: Transaction, id: string, nextIds: string[]) {
  const prev = await getAgentSubAgentIds(tx, id);
  const [x, y] = [[...new Set(prev)].sort(), [...new Set(nextIds)].sort()];
  if (x.length !== y.length || x.some((v, i) => v !== y[i])) await assertAgentsIdle(tx, [id, ...prev, ...nextIds]);
}
export async function claimSubAgents(
  tx: Transaction,
  pid: string,
  ids: string[],
  msg: string,
  release = false,
  free = false,
) {
  const notSelf = ne(ag.id, pid);
  if (release)
    await tx
      .update(ag)
      .set({ parentId: null })
      .where(and(eq(ag.parentId, pid), notSelf));
  if (!ids.length) return;
  const where = and(inArray(ag.id, ids), ...(free ? [isNull(ag.parentId), notSelf] : []));
  const claimed = await tx.update(ag).set({ parentId: pid }).where(where).returning({ id: ag.id });
  if (claimed.length !== ids.length) fail('INVALID_INPUT', msg);
}

// ── Live Definition & Publishing ──
export async function loadLiveDefinition(db: DbHandle, agentId: string): Promise<Def | null> {
  const row = await agCrud.get(db, agentId);
  if (!row) return null;
  const envWhere = row.runtimeEnvironmentId === null ? eq(rte.isDefault, true) : eq(rte.id, row.runtimeEnvironmentId);
  const plCols = { ...getTableColumns(pl), allowHooks: apl.allowHooks, allowMcp: apl.allowMcp };
  const plQ = db.select(plCols).from(apl).innerJoin(pl, eq(apl.pluginId, pl.id));
  const [srvMap, rawSkills, plRows, subRows, files, [runtimeEnvironment = null]] = await Promise.all([
    getBoundServersByAgentIds(db, [agentId]),
    getBoundSkills(db, agentId),
    plQ.where(eq(apl.agentId, agentId)).orderBy(asc(pl.id)),
    listSubAgents(db, agentId),
    loadAgentFiles(db, agentId),
    db.select({ id: rte.id, name: rte.name, versionId: rte.onlineVersionId }).from(rte).where(envWhere),
  ]);
  const srvRows = srvMap.get(agentId) ?? [];
  const skRows = rawSkills.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const genIds = idsOf(srvRows.filter((i) => i.kind === 'generated'));
  const [skFiles, plFiles, tools] = await Promise.all([
    Srv.getSkillFilesBySkillIds(db, idsOf(skRows)),
    Srv.getPluginFilesByPluginIds(db, idsOf(plRows)),
    genIds.length
      ? C.listRows(db, at, { where: [inArray(at.serverId, genIds)], orderBy: C.orderPair(at.createdAt, at.id, 'asc') })
      : [],
  ]);
  const parsedTools = tools.map((i) => SH.apiToolSchema.parse({ ...i, createdAt: ts(i.createdAt) }));
  const toolsBySrv = Object.groupBy(parsedTools, (i) => i.serverId);
  const plBindings = plRows.map(({ id: pluginId, allowHooks, allowMcp }) => ({ pluginId, allowHooks, allowMcp }));
  const servers = srvRows.map((i) => ({
    ...C.pickCols(i, 'id', 'name', 'kind', 'config', 'secretsEncrypted'),
    updatedAt: ts(i.updatedAt),
    ...(i.kind === 'generated' ? { tools: toolsBySrv[i.id] ?? [] } : {}),
  }));
  const skills = skRows.map((i) => ({
    ...Srv.toSkillDefinition(i),
    ...C.pickCols(i, 'id', 'sourceId', 'status', 'reviewedBy', 'reviewNote'),
    submittedAt: iso(i.submittedAt),
    reviewedAt: iso(i.reviewedAt),
    ...isoTs(i),
    files: (skFiles.get(i.id) ?? []).map(({ path, content }) => ({ path, content })),
  }));
  const plugins = plRows.map((i) => ({
    ...C.pickCols(i, 'id', 'slug', 'runtimeName', 'name', 'description', 'version', 'sourceId'),
    capabilities: SH.pluginInputSchema.shape.capabilities.parse(i.manifest),
    ...isoTs(i),
    files: (plFiles.get(i.id) ?? []).map(({ path, content, executable }) => ({ path, content, executable })),
  }));
  const sub = subRows.map((r) => ({ ...C.pickCols(r, 'id', 'name', 'publishedVersion'), updatedAt: ts(r.updatedAt) }));
  return {
    agent: { ...toAgent(row, idsOf(srvRows), idsOf(skRows), idsOf(subRows), plBindings), hasDraft: false },
    rules: isoDates(files.rules),
    outputStyles: isoDates(files.styles),
    workflows: isoDates(files.workflows),
    hooks: { enabled: row.hooksEnabled, config: row.hooksConfig, files: isoDates(files.hooks) },
    memoryPolicy: SH.resolveMemoryPolicy(row.memoryPolicy),
    resources: { servers, skills, plugins, subAgents: sub, runtimeEnvironment },
  };
}

export async function recordDraftVersionTx(tx: Transaction, agentId: string, note: string | null = null) {
  const def = await loadLiveDefinition(tx, agentId);
  return def ? insertAgentVersion(tx, agentId, def, note) : null;
}
async function lockAgentForToggle(tx: Transaction, id: string, nextEnabled: boolean) {
  await C.lockAgentBindings(tx);
  const agent = await agCrud.lock(tx, id);
  if (agent && agent.enabled !== nextEnabled) await assertAgentWithParentIdle(tx, agent);
  return agent;
}
export async function publishCurrentTx(tx: Transaction, agentId: string, note: string | null = null) {
  return (await lockAgentForToggle(tx, agentId, true))
    ? snapshotAndPublish(tx, agentId, { note: note ?? '发布', enable: true, validate: true })
    : null;
}
export const publishCurrent = (db: DbHandle, agentId: string, note: string | null = null) =>
  retryOnVersionConflict(() => db.transaction((tx) => publishCurrentTx(tx, agentId, note)));
async function applyDefinition(tx: Transaction, cur: AgentRow, def: Def) {
  const { agent } = def;
  if (cur.parentId === null) {
    await lockSubAgentBindings(tx, cur.id, agent.subAgentIds);
    await assertSubAgentChangeIdle(tx, cur.id, agent.subAgentIds);
    await claimSubAgents(tx, cur.id, agent.subAgentIds, '选中的子智能体已被删除或已绑定，请刷新后重新选择', true, true);
  } else {
    await assertAgentWithParentIdle(tx, cur);
    if (agent.pluginBindings.length || def.workflows.length) fail('INVALID_INPUT', '子智能体不能绑定插件或工作流');
  }
  await agCrud.update(tx, cur.id, {
    ...C.pickCols(agent, 'name', 'role', 'description', 'model', 'allowedTools', 'disallowedTools'),
    ...C.pickCols(agent, 'permissionMode', 'uiFormat', 'maxTurns', 'timeoutMs', 'runtimeEnvironmentId'),
    ...C.pickCols(agent, 'visibility', 'tags'),
    systemPromptMd: agent.systemPrompt,
    effort: agent.effort ?? null,
    maxBudgetUsd: String(agent.maxBudgetUsd),
    memoryPolicy: def.memoryPolicy,
    hooksEnabled: def.hooks.enabled,
    hooksConfig: def.hooks.config,
  });
  await syncBindings(tx, cur.id, C.pickCols(agent, 'serverIds', 'skillIds', 'pluginBindings'), true);
  await replaceAgentFiles(tx, cur.id, def);
}
export async function publishDefinitionTx(tx: Transaction, id: string, def: Def, note: string) {
  const agent = await lockAgentForToggle(tx, id, true);
  if (!agent) return null;
  await applyDefinition(tx, agent, def);
  return snapshotAndPublish(tx, id, { note, enable: true, validate: true, resources: def.resources });
}
export const publishDefinition = (db: DbHandle, id: string, def: Def, note: string) =>
  retryOnVersionConflict(() => db.transaction((tx) => publishDefinitionTx(tx, id, def, note)));
export async function markLatestPublishedTx(tx: Transaction, id: string) {
  return (await agCrud.lock(tx, id)) ? markPublished(tx, id, await latestAgentVersion(tx, id), true) : null;
}
export async function setAgentEnabledTx(tx: Transaction, id: string, enabled: boolean) {
  return (await lockAgentForToggle(tx, id, enabled)) ? agCrud.update(tx, id, { enabled, updatedAt: now() }) : null;
}
export const setAgentEnabled = (db: DbHandle, id: string, enabled: boolean) =>
  db.transaction((tx) => setAgentEnabledTx(tx, id, enabled));
