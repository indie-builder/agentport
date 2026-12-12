import { fail } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import type * as SH from '@agentport/shared';
import * as D from 'drizzle-orm';

import type { Database } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import { msgCrud } from './chat-conversations.js';
import * as C from './crud.js';

const { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } = D;
const { agents: ag, agentRuns: ar, agentServers: asrv, apiTools: at, approvalRequests: apr } = S;
const { conversations: cv, messages: msg, servers: sv } = S;

type GenToolInput = Pick<
  typeof at.$inferSelect,
  'id' | 'name' | 'description' | 'method' | 'pathTemplate' | 'paramsIn' | 'inputSchema' | 'approvalMode'
> & { outputSchema?: unknown };
type CatalogTool = Pick<GenToolInput, 'name' | 'description' | 'inputSchema' | 'approvalMode'> &
  Partial<Pick<GenToolInput, 'method' | 'pathTemplate' | 'paramsIn'>> & {
    outputSchema?: Record<string, unknown>;
    toolId?: string;
    baseUrl?: string;
  };
type ToolAgent = { allowedTools: readonly string[]; disallowedTools: readonly string[] };
type ToolServer = Pick<typeof sv.$inferSelect, 'id' | 'name' | 'config'> & {
  kind: string;
  tools?: readonly GenToolInput[];
};

const emptySchema = { type: 'object', properties: {} };
const optOut = (s: unknown) => (isRecord(s) ? { outputSchema: s } : {});
const matchPat = (p: string, tool: string, srv: string) => p === tool || p === `mcp__${srv}` || p === `mcp__${srv}__*`;
const cmpAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const httpTool = (x: unknown): CatalogTool[] => {
  if (!isRecord(x) || typeof x.name !== 'string') return [];
  const description = typeof x.description === 'string' ? x.description : '';
  const inputSchema = isRecord(x.inputSchema) ? x.inputSchema : emptySchema;
  return [{ name: x.name, description, inputSchema, ...optOut(x.outputSchema), approvalMode: 'allow' }];
};

function collectOpenUiTools(agent: ToolAgent, servers: readonly ToolServer[]) {
  const allow = agent.allowedTools.filter((r) => r.startsWith('mcp__'));
  const deny = agent.disallowedTools.filter((r) => r.startsWith('mcp__'));
  return servers.flatMap((s) => {
    if (s.kind !== 'http' && s.kind !== 'generated') return [];
    const baseUrl = typeof s.config.baseUrl === 'string' ? s.config.baseUrl : '';
    const tools: CatalogTool[] =
      s.kind === 'generated'
        ? (s.tools ?? []).map((t) => ({
            ...C.pickCols(t, 'name', 'description', 'inputSchema', 'approvalMode'),
            ...C.pickCols(t, 'method', 'pathTemplate', 'paramsIn'),
            ...optOut(t.outputSchema),
            toolId: t.id,
            baseUrl,
          }))
        : Array.isArray(s.config.toolCatalog)
          ? s.config.toolCatalog.flatMap(httpTool)
          : [];
    return tools.flatMap((t) => {
      const name = `mcp__${s.name}__${t.name}`;
      if (t.approvalMode === 'deny' || deny.some((p) => matchPat(p, name, s.name))) return [];
      if (allow.length && !allow.some((p) => matchPat(p, name, s.name))) return [];
      return [{ serverId: s.id, serverName: s.name, kind: s.kind, ...t, name }];
    });
  });
}

export async function listOpenUiTools(db: Database, agentId: string) {
  const agCols = C.pickCols(ag, 'allowedTools', 'disallowedTools');
  const [agent] = await db.select(agCols).from(ag).where(eq(ag.id, agentId)).limit(1);
  if (!agent) return [];
  const srvWhere = and(eq(asrv.agentId, agentId), inArray(sv.kind, ['http', 'generated'] as const));
  const rows = await db
    .select(C.pickCols(sv, 'id', 'name', 'kind', 'config'))
    .from(asrv)
    .innerJoin(sv, eq(asrv.serverId, sv.id))
    .where(srvWhere)
    .orderBy(...C.orderPair(sv.name, sv.id, 'asc'));
  const genIds = rows.filter((r) => r.kind === 'generated').map((r) => r.id);
  const genOpts = {
    where: [inArray(at.serverId, genIds), eq(at.enabled, true)],
    orderBy: [asc(at.serverId), asc(at.name)],
  };
  const genTools = genIds.length ? await C.listRows(db, at, genOpts) : [];
  const bySrv = Map.groupBy(genTools, (t) => t.serverId);
  return collectOpenUiTools(
    agent,
    rows.map((s) => ({ ...s, tools: bySrv.get(s.id) ?? [] })),
  );
}

export const listOpenUiToolsFromSnapshot = (
  agent: ToolAgent,
  serverRows: readonly SH.AgentDefinition['resources']['servers'][number][],
) => {
  const sorted = serverRows.toSorted((a, b) => cmpAsc(a.name, b.name) || cmpAsc(a.id, b.id));
  const withTools = sorted.map((s) => ({
    ...s,
    tools: (s.tools ?? []).filter((t) => t.enabled).toSorted((a, b) => cmpAsc(a.name, b.name)),
  }));
  return collectOpenUiTools(agent, withTools);
};

type CatalogToolIn = { name: string; title?: string | undefined; description?: string | undefined } & {
  inputSchema?: Record<string, unknown> | undefined;
  outputSchema?: Record<string, unknown> | undefined;
};
export async function cacheServerToolCatalog(db: Database, serverId: string, tools: CatalogToolIn[]) {
  const catalog = tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema ?? emptySchema,
    ...optOut(t.outputSchema),
  }));
  const config = sql`jsonb_set(${sv.config}, '{toolCatalog}', ${JSON.stringify(catalog)}::text::jsonb, true)`;
  await db.update(sv).set({ config }).where(eq(sv.id, serverId));
}

export const getMessageInConversation = msgCrud.getByParent;

export async function getRunDefinitionSnapshotForMessage(
  db: Database,
  cid: string,
  m: { runId: string | null; sdkMessageUuid: string | null },
): Promise<SH.AgentDefinition | null> {
  if (m.runId === null && m.sdkMessageUuid === null) return null;
  const defSql = sql`select coalesce(r.definition_snapshot, v.definition) as def`;
  const joinVer = sql`left join ${S.agentVersions} v on v.agent_id = r.agent_id and v.version = r.agent_version`;
  const query =
    m.runId !== null
      ? sql`${defSql} from ${ar} r ${joinVer} where r.id = ${m.runId} limit 1`
      : sql`with recursive anc as (
          select c.parent_id as id, 1 as depth, array[c.id, c.parent_id] as path
          from ${cv} c where c.id = ${cid} and c.parent_id is not null and c.parent_id <> c.id
          union all
          select p.parent_id, a.depth + 1, a.path || p.parent_id from anc a join ${cv} p on p.id = a.id
          where a.depth < 16 and p.parent_id is not null and not (p.parent_id = any(a.path))
        ) ${defSql} from anc a
        join ${msg} m on m.conversation_id = a.id and m.sdk_message_uuid = ${m.sdkMessageUuid}
          and m.role = 'assistant' and m.ui_format = 'openui' and m.run_id is not null
        join ${ar} r on r.id = m.run_id ${joinVer} order by a.depth asc, m.id asc limit 1`;
  const [row] = await db.execute<{ def: SH.AgentDefinition | string | null }>(query);
  return typeof row?.def === 'string' ? (JSON.parse(row.def) as SH.AgentDefinition) : (row?.def ?? null);
}

export const patchMessageUiState = (
  db: Database,
  cid: string,
  mid: string,
  blockKey: string,
  state: Record<string, unknown>,
  maxTotalBytes: number,
): Promise<'ok' | 'not_found' | 'too_large'> =>
  db.transaction(async (tx) => {
    const cond = and(eq(msg.conversationId, cid), eq(msg.role, 'assistant'), eq(msg.uiFormat, 'openui'));
    const row = await msgCrud.lock(tx, mid, cond);
    if (!row) return 'not_found';
    const ui = row.uiState;
    const existing = isRecord(ui) && ui.version === 1 && isRecord(ui.blocks) ? ui.blocks : {};
    const next = { version: 1, blocks: { ...existing, [blockKey]: state } };
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > maxTotalBytes) return 'too_large';
    await tx.update(msg).set({ uiState: next }).where(eq(msg.id, mid));
    return 'ok';
  });

const now = sql`now()`;
const aprCols = C.pickCols(apr, 'id', 'approvedAt', 'authorizationExpiresAt');
const aprResetA = { approvedAt: null, approvedByBusinessId: null, deniedAt: null, deniedByBusinessId: null };
const aprResetB = { expiredAt: null, supersededAt: null, authorizationExpiresAt: null };
const selectApr = (db: Database, where: D.SQL | undefined) => db.select(aprCols).from(apr).where(where).limit(1);
const openuiKey = (c: string, s: string, t: string, h: string) =>
  and(eq(apr.conversationId, c), eq(apr.serverId, s), eq(apr.toolName, t), eq(apr.decisionHash, h), isNull(apr.runId));
const openuiLive = (...w: (D.SQL | undefined)[]) =>
  and(...w, isNull(apr.deniedAt), isNull(apr.expiredAt), isNull(apr.supersededAt));

export async function requestOpenUiApproval(
  db: Database,
  i: { conversationId: string; messageId: string; serverId: string; toolName: string; decisionHash: string },
) {
  const expiresAt = sql`now() + interval '1 hour'`;
  const setWhere = sql`${apr.approvedAt} is null or ${apr.supersededAt} is not null or ${apr.authorizationExpiresAt} is null or ${apr.authorizationExpiresAt} <= now()`;
  const [row] = await db
    .insert(apr)
    .values({ id: newId('approval'), runId: null, source: 'openui', ...i, expiresAt })
    .onConflictDoUpdate({
      target: [apr.conversationId, apr.serverId, apr.toolName, apr.decisionHash],
      targetWhere: isNull(apr.runId),
      set: { messageId: i.messageId, createdAt: now, ...aprResetA, ...aprResetB, expiresAt },
      setWhere,
    })
    .returning(aprCols);
  const key = openuiKey(i.conversationId, i.serverId, i.toolName, i.decisionHash);
  return row ?? C.mustFirst(await selectApr(db, key), 'approval insert');
}

export async function approveOpenUiApproval(db: Database, cid: string, id: string, by: string | null = null) {
  const scope = and(eq(apr.id, id), eq(apr.conversationId, cid), isNull(apr.runId));
  const patch = { approvedAt: now, approvedByBusinessId: by, authorizationExpiresAt: sql`now() + interval '8 hours'` };
  const ready = openuiLive(scope, isNull(apr.approvedAt), or(isNull(apr.expiresAt), gt(apr.expiresAt, now)));
  const [row] = await db.update(apr).set(patch).where(ready).returning(aprCols);
  if (row) return row;
  const exCols = {
    ...aprCols,
    ...C.pickCols(apr, 'deniedAt', 'expiredAt', 'supersededAt'),
    valid: sql<boolean>`${apr.authorizationExpiresAt} > now()`,
  };
  const [ex] = await db.select(exCols).from(apr).where(scope).limit(1);
  if (!ex) return null;
  if (!ex.supersededAt && !ex.deniedAt && ex.approvedAt && !ex.expiredAt && ex.valid)
    return C.pickCols(ex, 'id', 'approvedAt', 'authorizationExpiresAt');
  const reason = ex.supersededAt
    ? '该审批请求已失效，不能再批准'
    : ex.deniedAt
      ? '该审批请求已拒绝，不能再批准'
      : '该批准已过期，不能直接重新批准';
  fail('CONFLICT', `${reason}；请重新发起工具调用生成新的待批准记录`);
}

export const getOpenUiApproval = async (db: Database, c: string, s: string, t: string, h: string) => {
  const w = openuiLive(openuiKey(c, s, t, h), isNotNull(apr.approvedAt), gt(apr.authorizationExpiresAt, now));
  return C.first(await selectApr(db, w));
};

export const openui = { getOpenUiApproval };
