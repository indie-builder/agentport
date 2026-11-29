import { AppError } from '@agentport/core';
import { isRecord } from '@agentport/core/record';
import type { AgentDefinition } from '@agentport/shared';
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database } from '../client.js';
import { newId } from '../id.js';
import * as s from '../schema.js';
import { getAgentVersion } from './agent-configs.js';
import * as c from './crud.js';

export interface OpenUiToolRow {
  serverId: string;
  serverName: string;
  kind: 'http' | 'generated';
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  approvalMode: 'allow' | 'ask' | 'deny';
  toolId?: string;
  method?: string;
  pathTemplate?: string;
  paramsIn?: string;
  baseUrl?: string;
}

const matchesToolPattern = (pattern: string, toolName: string, serverName: string) =>
  pattern === toolName || pattern === `mcp__${serverName}` || pattern === `mcp__${serverName}__*`;
const compareAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function toServerOpenUiTools(
  server: { id: string; name: string; kind: 'http' | 'generated'; config: Record<string, unknown> },
  generatedTools: ReadonlyArray<{
    id: string;
    name: string;
    description: string;
    method: string;
    pathTemplate: string;
    paramsIn: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: unknown;
    approvalMode: 'allow' | 'ask' | 'deny';
  }>,
): OpenUiToolRow[] {
  const baseUrl = typeof server.config.baseUrl === 'string' ? server.config.baseUrl : '';
  const shared = { serverId: server.id, serverName: server.name, kind: server.kind };
  if (server.kind === 'generated') {
    return generatedTools.map(
      ({
        id,
        name,
        description,
        inputSchema,
        outputSchema,
        approvalMode,
        method,
        pathTemplate,
        paramsIn,
      }) => ({
        ...shared,
        name: `mcp__${server.name}__${name}`,
        description,
        inputSchema,
        approvalMode,
        toolId: id,
        method,
        pathTemplate,
        paramsIn,
        baseUrl,
        ...c.definedPatch({ outputSchema: isRecord(outputSchema) ? outputSchema : undefined }),
      }),
    );
  }
  const catalog = server.config.toolCatalog;
  if (!Array.isArray(catalog)) return [];
  return catalog.flatMap((item) =>
    !isRecord(item) || typeof item.name !== 'string'
      ? []
      : [
          {
            ...shared,
            name: `mcp__${server.name}__${item.name}`,
            description: typeof item.description === 'string' ? item.description : '',
            inputSchema: isRecord(item.inputSchema)
              ? item.inputSchema
              : { type: 'object', properties: {} },
            approvalMode: 'allow' as const,
            ...c.definedPatch({
              outputSchema: isRecord(item.outputSchema) ? item.outputSchema : undefined,
            }),
          },
        ],
  );
}

function filterOpenUiTools(
  agent: { allowedTools: readonly string[]; disallowedTools: readonly string[] },
  tools: OpenUiToolRow[],
) {
  const allow = agent.allowedTools.filter((rule) => rule.startsWith('mcp__'));
  const deny = agent.disallowedTools.filter((rule) => rule.startsWith('mcp__'));
  return tools.filter(
    (t) =>
      !deny.some((p) => matchesToolPattern(p, t.name, t.serverName)) &&
      (allow.length === 0 || allow.some((p) => matchesToolPattern(p, t.name, t.serverName))),
  );
}

export async function listOpenUiTools(db: Database, agentId: string) {
  const agent = await c.pickOne(
    db,
    s.agents,
    { allowedTools: s.agents.allowedTools, disallowedTools: s.agents.disallowedTools },
    eq(s.agents.id, agentId),
  );
  if (!agent) return [];
  const rows = await db
    .select({
      id: s.servers.id,
      name: s.servers.name,
      kind: s.servers.kind,
      config: s.servers.config,
    })
    .from(s.agentServers)
    .innerJoin(s.servers, eq(s.agentServers.serverId, s.servers.id))
    .where(
      and(
        eq(s.agentServers.agentId, agentId),
        inArray(s.servers.kind, ['http', 'generated'] as const),
      ),
    )
    .orderBy(asc(s.servers.name), asc(s.servers.id));
  const generatedIds = rows.filter((r) => r.kind === 'generated').map((r) => r.id);
  const t = s.apiTools;
  const generatedTools =
    generatedIds.length === 0
      ? []
      : await db
          .select({
            id: t.id,
            serverId: t.serverId,
            name: t.name,
            description: t.description,
            method: t.method,
            pathTemplate: t.pathTemplate,
            paramsIn: t.paramsIn,
            inputSchema: t.inputSchema,
            outputSchema: t.outputSchema,
            approvalMode: t.approvalMode,
          })
          .from(t)
          .where(and(inArray(t.serverId, generatedIds), eq(t.enabled, true)))
          .orderBy(asc(t.serverId), asc(t.name));
  const toolsByServer = c.mapGroupBy(generatedTools, (tool) => tool.serverId);
  return filterOpenUiTools(
    agent,
    rows.flatMap((srv) =>
      srv.kind === 'http' || srv.kind === 'generated'
        ? toServerOpenUiTools({ ...srv, kind: srv.kind }, toolsByServer.get(srv.id) ?? [])
        : [],
    ),
  );
}

export function listOpenUiToolsFromSnapshot(
  agent: { allowedTools: readonly string[]; disallowedTools: readonly string[] },
  serverRows: readonly AgentDefinition['resources']['servers'][number][],
) {
  const ordered = serverRows
    .filter(
      (
        srv,
      ): srv is AgentDefinition['resources']['servers'][number] & { kind: 'http' | 'generated' } =>
        srv.kind === 'http' || srv.kind === 'generated',
    )
    .toSorted((a, b) => compareAsc(a.name, b.name) || compareAsc(a.id, b.id));
  return filterOpenUiTools(
    agent,
    ordered.flatMap((server) =>
      toServerOpenUiTools(
        server,
        (server.tools ?? [])
          .filter((t) => t.enabled)
          .toSorted((a, b) => compareAsc(a.name, b.name)),
      ),
    ),
  );
}

export async function cacheServerToolCatalog(
  db: Database,
  serverId: string,
  tools: Array<{
    name: string;
    title?: string | undefined;
    description?: string | undefined;
    inputSchema?: Record<string, unknown> | undefined;
    outputSchema?: Record<string, unknown> | undefined;
  }>,
) {
  const catalog = tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    ...c.definedPatch({ outputSchema: isRecord(t.outputSchema) ? t.outputSchema : undefined }),
  }));
  await db
    .update(s.servers)
    .set({
      config: sql`jsonb_set(${s.servers.config}, '{toolCatalog}', ${JSON.stringify(catalog)}::jsonb, true)`,
    })
    .where(eq(s.servers.id, serverId));
}

export function getMessageInConversation(db: Database, conversationId: string, messageId: string) {
  const m = s.messages;
  return c.pickOne(
    db,
    m,
    {
      id: m.id,
      role: m.role,
      uiFormat: m.uiFormat,
      content: m.content,
      uiProgram: m.uiProgram,
      uiState: m.uiState,
      runId: m.runId,
      sdkMessageUuid: m.sdkMessageUuid,
    },
    and(eq(m.id, messageId), eq(m.conversationId, conversationId)),
  );
}

export async function getRunDefinitionSnapshot(db: Database, runId: string) {
  const run = await c.pickOne(
    db,
    s.agentRuns,
    {
      agentId: s.agentRuns.agentId,
      agentVersion: s.agentRuns.agentVersion,
      definitionSnapshot: s.agentRuns.definitionSnapshot,
    },
    eq(s.agentRuns.id, runId),
  );
  if (!run) return null;
  if (run.definitionSnapshot !== null) return run.definitionSnapshot;
  return run.agentVersion === null
    ? null
    : ((await getAgentVersion(db, run.agentId, run.agentVersion))?.definition ?? null);
}

const MAX_FORK_ANCESTOR_DEPTH = 16;

export async function getRunDefinitionSnapshotForMessage(
  db: Database,
  conversationId: string,
  message: { runId: string | null; sdkMessageUuid: string | null },
) {
  if (message.runId !== null) return getRunDefinitionSnapshot(db, message.runId);
  if (message.sdkMessageUuid === null) return null;
  let currentId = conversationId;
  const visited = new Set([conversationId]);
  for (let depth = 0; depth < MAX_FORK_ANCESTOR_DEPTH; depth += 1) {
    const parentId = await c.pickVal(
      db,
      s.conversations,
      s.conversations.parentId,
      eq(s.conversations.id, currentId),
    );
    if (!parentId || visited.has(parentId)) return null;
    visited.add(parentId);
    currentId = parentId;
    const runId = await c.pickVal(
      db,
      s.messages,
      s.messages.runId,
      and(
        eq(s.messages.conversationId, currentId),
        eq(s.messages.sdkMessageUuid, message.sdkMessageUuid),
        eq(s.messages.role, 'assistant'),
        eq(s.messages.uiFormat, 'openui'),
        isNotNull(s.messages.runId),
      ),
    );
    if (runId !== null) return getRunDefinitionSnapshot(db, runId);
  }
  return null;
}

export function patchMessageUiState(
  db: Database,
  conversationId: string,
  messageId: string,
  blockKey: string,
  state: Record<string, unknown>,
  maxTotalBytes: number,
): Promise<'ok' | 'not_found' | 'too_large'> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ uiState: s.messages.uiState })
      .from(s.messages)
      .where(
        and(
          eq(s.messages.id, messageId),
          eq(s.messages.conversationId, conversationId),
          eq(s.messages.role, 'assistant'),
          eq(s.messages.uiFormat, 'openui'),
        ),
      )
      .limit(1)
      .for('update');
    if (!row) return 'not_found';
    const existingBlocks =
      isRecord(row.uiState) && row.uiState.version === 1 && isRecord(row.uiState.blocks)
        ? row.uiState.blocks
        : {};
    const nextEnvelope = { version: 1, blocks: { ...existingBlocks, [blockKey]: state } };
    if (Buffer.byteLength(JSON.stringify(nextEnvelope), 'utf8') > maxTotalBytes) return 'too_large';
    await tx.update(s.messages).set({ uiState: nextEnvelope }).where(eq(s.messages.id, messageId));
    return 'ok';
  });
}

const approvalColumns = {
  id: s.approvalRequests.id,
  approvedAt: s.approvalRequests.approvedAt,
  authorizationExpiresAt: s.approvalRequests.authorizationExpiresAt,
};

export async function requestOpenUiApproval(
  db: Database,
  input: { conversationId: string; messageId: string; serverId: string; toolName: string },
) {
  const ar = s.approvalRequests;
  const row = c.firstOrNull(
    await db
      .insert(ar)
      .values({ id: newId('approval'), runId: null, ...input, source: 'openui' })
      .onConflictDoUpdate({
        target: [ar.conversationId, ar.serverId, ar.toolName],
        targetWhere: isNull(ar.runId),
        set: {
          messageId: input.messageId,
          approvedAt: null,
          approvedByBusinessId: null,
          authorizationExpiresAt: null,
        },
        setWhere: sql`${ar.approvedAt} is null or ${ar.authorizationExpiresAt} is null or ${ar.authorizationExpiresAt} < now()`,
      })
      .returning(approvalColumns),
  );
  if (row) return row;
  const existing = await c.pickOne(
    db,
    ar,
    approvalColumns,
    and(
      eq(ar.conversationId, input.conversationId),
      isNull(ar.runId),
      eq(ar.serverId, input.serverId),
      eq(ar.toolName, input.toolName),
    ),
  );
  if (!existing) throw new Error('approval insert returned no row');
  return existing;
}

export async function approveOpenUiApproval(
  db: Database,
  conversationId: string,
  approvalId: string,
  approvedByBusinessId: string | null = null,
) {
  const ar = s.approvalRequests;
  const row = c.firstOrNull(
    await db
      .update(ar)
      .set({
        approvedAt: sql`now()`,
        approvedByBusinessId,
        authorizationExpiresAt: sql`now() + interval '8 hours'`,
      })
      .where(
        and(
          eq(ar.id, approvalId),
          eq(ar.conversationId, conversationId),
          isNull(ar.runId),
          isNull(ar.approvedAt),
        ),
      )
      .returning(approvalColumns),
  );
  if (row) return row;
  const existing = await c.pickOne(
    db,
    ar,
    { ...approvalColumns, valid: sql<boolean>`${ar.authorizationExpiresAt} > now()` },
    and(eq(ar.id, approvalId), eq(ar.conversationId, conversationId), isNull(ar.runId)),
  );
  if (!existing) return null;
  if (existing.valid === true)
    return {
      id: existing.id,
      approvedAt: existing.approvedAt,
      authorizationExpiresAt: existing.authorizationExpiresAt,
    };
  throw new AppError(
    'CONFLICT',
    '该批准已过期，不能直接重新批准；请重新发起工具调用生成新的待批准记录',
  );
}

export const getOpenUiApproval = (
  db: Database,
  conversationId: string,
  serverId: string,
  toolName: string,
) =>
  c.pickOne(
    db,
    s.approvalRequests,
    approvalColumns,
    and(
      eq(s.approvalRequests.conversationId, conversationId),
      eq(s.approvalRequests.serverId, serverId),
      eq(s.approvalRequests.toolName, toolName),
      isNull(s.approvalRequests.runId),
      gt(s.approvalRequests.authorizationExpiresAt, sql`now()`),
    ),
  );
