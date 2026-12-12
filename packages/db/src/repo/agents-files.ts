import { fail } from '@agentport/core';
import * as SH from '@agentport/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { AnyPgColumn, AnyPgTable, PgInsertValue } from 'drizzle-orm/pg-core';

import type { Database, DbHandle, Transaction } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { agents: ag, agentHookFiles: ahf, agentOutputStyles: aos, agentPlugins: apl } = S;
const { agentRules: arul, agentServers: asrv, agentSkills: ask, agentWorkflows: awf, servers: sv, skills: sk } = S;

export const agCrud = C.entityCrud(ag);
const rulesCrud = C.childCrud(arul, arul.agentId, [asc(arul.slug)]);
const hooksCrud = C.childCrud(ahf, ahf.agentId, [asc(ahf.path), asc(ahf.id)]);
const stylesCrud = C.childCrud(aos, aos.agentId, [asc(aos.slug)]);
const wfCrud = C.childCrud(awf, awf.agentId, [asc(awf.slug)]);

export const OMIT_LIFE = [
  'publishedVersion',
  'publishedAt',
  'archivedAt',
  'deletedAt',
  'createdAt',
  'updatedAt',
] as const;
const FILE_OMIT = ['id', 'agentId', 'createdAt', 'updatedAt'] as const;
export const DEFAULT_SLUG = 'assistant';

export type JsonObj = Record<string, unknown>;
export type Def = SH.AgentDefinition;
export type AgentRow = typeof ag.$inferSelect;
type MetaKeys = (typeof OMIT_LIFE)[number] | 'id' | 'isDefault' | 'hooksEnabled' | 'hooksConfig' | 'memoryPolicy';
export type AgentWrite = Omit<AgentRow, MetaKeys | 'parentId' | 'runtimeEnvironmentId'> & {
  parentId?: string | null;
  runtimeEnvironmentId?: string | null;
};
export type AgentPatch = Partial<Omit<AgentWrite, 'createdBy' | 'ownerBusinessId'>>;
type ChildFields<T extends AnyPgTable> = Omit<T['$inferSelect'], (typeof FILE_OMIT)[number]>;
export type RuleFields = ChildFields<typeof arul>;
export type StyleFields = ChildFields<typeof aos>;
type WorkflowFields = ChildFields<typeof awf>;
export type HookFields = ChildFields<typeof ahf>;
export type AgentFiles = {
  rules?: RuleFields[];
  styles?: StyleFields[];
  workflows?: WorkflowFields[];
  hooks?: HookFields[];
};
type Bindings = C.PatchOf<{ serverIds: string[]; skillIds: string[]; pluginBindings: SH.Agent['pluginBindings'] }>;

export const now = () => new Date();
export const ts = (d: Date) => d.toISOString();
export const iso = (d: Date | null) => d?.toISOString() ?? null;
export const isoTs = (r: { createdAt: Date; updatedAt: Date }) => ({
  createdAt: ts(r.createdAt),
  updatedAt: ts(r.updatedAt),
});
export const isoDates = <T extends { createdAt: Date; updatedAt: Date }>(rows: T[]) =>
  rows.map((r) => ({ ...r, ...isoTs(r) }));
export const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => r.id);
export const assertNotReservedSlug = (slug: string) => {
  if (slug === DEFAULT_SLUG) fail('INVALID_INPUT', `slug '${DEFAULT_SLUG}' 保留给平台通用助手，请换一个`);
};
export const omitKeys = <T extends object, K extends keyof T>(obj: T, keys: readonly K[]) => {
  const out = { ...obj };
  for (const k of keys) delete out[k];
  return out as Omit<T, K>;
};

export const activeAgentWhere = sql`${ag.archivedAt} is null and ${ag.deletedAt} is null`;
export const isAgentInactive = (r: { archivedAt: Date | null; deletedAt: Date | null }) =>
  r.archivedAt !== null || r.deletedAt !== null;

export function toAgent(
  r: AgentRow,
  serverIds: string[],
  skillIds: string[],
  subAgentIds: string[] = [],
  pluginBindings: SH.Agent['pluginBindings'] = [],
): SH.Agent & { archivedAt: string | null; deletedAt: string | null } {
  return {
    ...omitKeys(r, ['systemPromptMd', 'hooksEnabled', 'hooksConfig', 'memoryPolicy', 'effort']),
    systemPrompt: r.systemPromptMd,
    serverIds,
    skillIds,
    pluginBindings,
    subAgentIds,
    maxBudgetUsd: Number(r.maxBudgetUsd),
    monthlyBudgetUsd: r.monthlyBudgetUsd === null ? null : Number(r.monthlyBudgetUsd),
    budgetAlertRatio: Number(r.budgetAlertRatio),
    ...(r.effort === null ? {} : { effort: r.effort }),
    publishedAt: iso(r.publishedAt),
    archivedAt: iso(r.archivedAt),
    deletedAt: iso(r.deletedAt),
    ...isoTs(r),
  };
}

// ── Rules, Hooks, Output Styles, Workflows ──
const delAgentKey = (t: AnyPgTable, fk: AnyPgColumn, col: AnyPgColumn) => (db: DbHandle, aid: string, v: string) =>
  C.deleteWhere(db, t, eq(fk, aid), eq(col, v));
export const listRules = rulesCrud.listByParent;
export const upsertRule = (db: DbHandle, agentId: string, i: RuleFields) =>
  C.upsertOne(db, arul, { id: newId('rule'), agentId, ...i }, [arul.agentId, arul.slug], { ...i, updatedAt: now() });
export const deleteRule = delAgentKey(arul, arul.agentId, arul.slug);
export const listHookFiles = hooksCrud.listByParent;
export const upsertHookFile = (db: DbHandle, agentId: string, i: HookFields) => {
  const vals = { id: newId('agentHookFile'), agentId, ...i };
  return C.upsertOne(db, ahf, vals, [ahf.agentId, ahf.path], { ...i, updatedAt: now() });
};
export const deleteHookFile = delAgentKey(ahf, ahf.agentId, ahf.path);
export const updateHooksSettings = (db: DbHandle, id: string, s: { enabled: boolean; config: JsonObj | null }) =>
  C.updateExists(db, ag, { hooksEnabled: s.enabled, hooksConfig: s.config, updatedAt: now() }, eq(ag.id, id));
export const listOutputStyles = stylesCrud.listByParent;
export const upsertOutputStyle = (db: DbHandle, agentId: string, i: Omit<StyleFields, 'isSelected'>) =>
  db.transaction(async (tx) => {
    await tx.select({ id: ag.id }).from(ag).where(eq(ag.id, agentId)).for('no key update');
    await tx.update(aos).set({ isSelected: false }).where(eq(aos.agentId, agentId));
    const row = { ...i, isSelected: true };
    const vals = { id: newId('outputStyle'), agentId, ...row };
    return C.upsertOne(tx, aos, vals, [aos.agentId, aos.slug], { ...row, updatedAt: now() });
  });
export const unselectOutputStyle = (db: DbHandle, aid: string, slug: string) =>
  C.updateExists(db, aos, { isSelected: false, updatedAt: now() }, eq(aos.agentId, aid), eq(aos.slug, slug));
export const deleteOutputStyle = delAgentKey(aos, aos.agentId, aos.slug);
export const listWorkflows = wfCrud.listByParent;
export async function listAgentIdsWithWorkflows(db: DbHandle, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db.selectDistinct({ id: awf.agentId }).from(awf).where(inArray(awf.agentId, ids));
  return new Set(rows.map((r) => r.id));
}
export const createWorkflow = (db: DbHandle, agentId: string, i: WorkflowFields) =>
  wfCrud.insert(db, { id: newId('agentWorkflow'), agentId, ...i });
export async function updateWorkflow(db: DbHandle, aid: string, id: string, p: Partial<WorkflowFields>, exp?: Date) {
  const stale = exp ? C.notStale(awf.updatedAt, exp) : undefined;
  const set = { ...p, updatedAt: C.touchUpdatedAt(awf.updatedAt) };
  const row = await C.updateOne(db, awf, set, eq(awf.agentId, aid), eq(awf.id, id), stale);
  if (!row && exp && (await wfCrud.getByParent(db, aid, id))) fail('CONFLICT_STALE', '工作流已被修改，请刷新后重试');
  return row;
}
export const deleteWorkflow = wfCrud.delByParent;

// ── Unified Child Files & Bindings ──
export async function loadAgentFiles(db: DbHandle, id: string) {
  const [rules, styles, workflows, hooks] = await Promise.all([
    rulesCrud.listByParent(db, id),
    stylesCrud.listByParent(db, id),
    wfCrud.listByParent(db, id),
    hooksCrud.listByParent(db, id),
  ]);
  return { rules, styles, workflows, hooks };
}
async function insertAgentFiles(tx: Transaction, agentId: string, f: AgentFiles) {
  const specs = [
    [arul, 'rule', f.rules],
    [aos, 'outputStyle', f.styles],
    [awf, 'agentWorkflow', f.workflows],
    [ahf, 'agentHookFile', f.hooks],
  ] as const;
  for (const [table, kind, rows] of specs) {
    if (!rows?.length) continue;
    const vals = rows.map((r) => ({ ...omitKeys(r as JsonObj, FILE_OMIT), id: newId(kind), agentId }));
    await tx.insert(table as AnyPgTable).values(vals);
  }
}
export async function replaceAgentFiles(tx: Transaction, agentId: string, def: Def) {
  const prep = <T extends { createdAt: string; updatedAt: string }>(items: T[]) =>
    items.map((i) => ({ ...i, agentId, createdAt: new Date(i.createdAt), updatedAt: new Date(i.updatedAt) }));
  await rulesCrud.replace(tx, agentId, prep(def.rules));
  await stylesCrud.replace(tx, agentId, prep(def.outputStyles));
  await wfCrud.replace(tx, agentId, prep(def.workflows));
  await hooksCrud.replace(tx, agentId, prep(def.hooks.files));
}
export async function syncBindings(tx: Transaction, agentId: string, b: Bindings, replace = false) {
  const put = async <T extends AnyPgTable>(t: T, fk: AnyPgColumn, col: string, ids?: string[]) => {
    if (!ids) return;
    const rows = ids.map((v) => ({ agentId, [col]: v })) as PgInsertValue<T>[];
    if (replace) await C.replaceChild(tx, t, fk, agentId, rows);
    else if (rows.length) await tx.insert(t).values(rows);
  };
  await put(asrv, asrv.agentId, 'serverId', b.serverIds);
  await put(ask, ask.agentId, 'skillId', b.skillIds);
  const plb = b.pluginBindings;
  if (!plb) return;
  if (plb.length && (await agCrud.get(tx, agentId))?.parentId != null) {
    fail('INVALID_INPUT', SH.SUB_AGENT_PLUGIN_BINDING_MESSAGE);
  }
  const rows = plb.map((p) => ({ agentId, ...p }));
  await C.replaceChild(tx, apl, apl.agentId, agentId, rows);
}
export async function seedAgent(
  tx: Transaction,
  values: typeof ag.$inferInsert,
  bindings: Bindings,
  files?: AgentFiles,
) {
  const row = await agCrud.insert(tx, values);
  await syncBindings(tx, row.id, bindings);
  if (files) await insertAgentFiles(tx, row.id, files);
  return row;
}

// ── Binding & Resource Lookups ──
async function groupKv<V>(ids: string[], load: () => Promise<Array<{ k: string | null; v: V }>>) {
  const out = new Map<string, V[]>();
  if (!ids.length) return out;
  for (const { k, v } of await load()) {
    if (k === null) continue;
    const list = out.get(k);
    if (list) list.push(v);
    else out.set(k, [v]);
  }
  return out;
}
const pluckBy =
  <Col extends AnyPgColumn>(t: AnyPgTable, col: Col, fk: AnyPgColumn) =>
  (db: DbHandle, id: string) =>
    C.pluck(db, t, col, { where: [eq(fk, id)], orderBy: [asc(col)] });

export const getAgentServerIds = pluckBy(asrv, asrv.serverId, asrv.agentId);
export const getPublishedSkillIds = async (db: DbHandle, ids: string[]) =>
  new Set(ids.length ? await C.pluck(db, sk, sk.id, { where: [inArray(sk.id, ids), eq(sk.status, 'published')] }) : []);
export const getAgentSkillIds = pluckBy(ask, ask.skillId, ask.agentId);
export const listSubAgents = (db: DbHandle, id: string) =>
  agCrud.list(db, { where: [eq(ag.parentId, id)], orderBy: [asc(ag.id)] });
export const getAgentSubAgentIds = pluckBy(ag, ag.id, ag.parentId);
export const listAgentSubAgentIds = (db: Database, ids: string[]) =>
  groupKv(ids, () =>
    db.select({ k: ag.parentId, v: ag.id }).from(ag).where(inArray(ag.parentId, ids)).orderBy(asc(ag.id)),
  );
export const getAgentsByIds = (db: DbHandle, ids: string[]) =>
  ids.length ? agCrud.list(db, { where: [inArray(ag.id, ids)] }) : Promise.resolve([]);
export const getResourceOwners = (
  db: DbHandle,
  kind: 'skill' | 'server' | 'plugin' | 'runtime_environment',
  ids: string[],
) => {
  if (!ids.length) return Promise.resolve([]);
  const t = C.resourceTables[kind];
  return db.select({ id: t.id, ownerBusinessId: t.ownerBusinessId }).from(t).where(inArray(t.id, ids));
};
export const getBoundServersByAgentIds = (db: DbHandle, ids: string[]) =>
  groupKv(ids, () => {
    const q = db.select({ k: asrv.agentId, v: sv }).from(asrv).innerJoin(sv, eq(asrv.serverId, sv.id));
    return q.where(inArray(asrv.agentId, ids)).orderBy(asc(asrv.agentId), asc(asrv.serverId));
  });
export const getBoundSkills = async (db: DbHandle, agentId: string) =>
  (await getBoundSkillsByAgentIds(db, [agentId])).get(agentId) ?? [];
export const getBoundSkillsByAgentIds = (db: DbHandle, ids: string[]) =>
  groupKv(ids, () => {
    const q = db.select({ k: ask.agentId, v: sk }).from(ask).innerJoin(sk, eq(ask.skillId, sk.id));
    return q.where(and(inArray(ask.agentId, ids), eq(sk.status, 'published'))).orderBy(asc(ask.agentId), asc(sk.slug));
  });
