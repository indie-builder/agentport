import { externalV1Contract } from '@agentport/contract';
import { envProviderDestination, fail, providerRouteDestination } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { accessFilter, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { readIdempotencyKey } from '../../http/idempotency.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { collectPages, cursorOption, invalidCursor, mapPage, requireCursorPage } from '../../http/pagination.js';
import { listWorkspaceOutputs } from '../../lib/outputs.js';
import { checkPromptPolicy } from '../runs/access.js';
import { cancelAgentRun } from '../runs/enqueue.js';
import { authApiToken, authorizeExternalRun, submitExternalRun } from './auth.js';

const os = routerFor(externalV1Contract);
const [auditRun, auditIntegration] = [domainAudit('agent.run'), domainAudit('integration')];
const parseExpand = (expand: string | string[] | undefined) =>
  new Set((Array.isArray(expand) ? expand : (expand?.split(',') ?? [])).map((v) => v.trim()).filter(Boolean));

async function listRunOutputsForExternal(ctx: Ctx, run: { id: string; agentId: string; conversationId: string }) {
  const slug = await repo.agents.findAgentSlug(ctx.db, run.agentId);
  if (slug === null) return [];
  const files = await collectPages((o) =>
    listWorkspaceOutputs(ctx, {
      slug,
      conversationId: run.conversationId,
      runId: run.id,
      limit: o.limit ?? 200,
      ...(o.cursor && { before: o.cursor }),
    }),
  );
  return files.map(({ path, mediaType, size, sha256 }) => ({ path, mediaType, size, sha256 }));
}

export const v1Router = os.router({
  agents: {
    list: os.agents.list.handler(async ({ input: { query: q }, context: c }) => {
      const tok = await authApiToken(c, 'agents.read');
      const anchor = q.cursor === undefined ? undefined : S.decodeCursor(q.cursor, 2);
      if (q.cursor !== undefined && (!anchor?.[1] || anchor[0] !== 'name' || anchor.some((p) => p.includes('\0'))))
        return invalidCursor();
      const access = accessFilter(c, 'agents.read');
      if (tok.allowedAgentIds === null) {
        const cur = anchor ? { cursor: anchor[1], cursorSort: anchor[0] } : {};
        return requireCursorPage(
          await repo.agents.listAgents(c.db, { access, enabled: true, sort: 'name', limit: q.limit, ...cur }),
        );
      }
      const allowed = new Set(tok.allowedAgentIds);
      const all = allowed.size
        ? (await repo.agents.listAgents(c.db, access, undefined, { enabled: true, sort: 'name' })).filter((a) =>
            allowed.has(a.id),
          )
        : [];
      let start = 0;
      if (anchor?.[1] !== undefined) {
        const idx = all.findIndex((a) => a.id === anchor[1]);
        if (idx === -1) return invalidCursor();
        start = idx + 1;
      }
      const items = all.slice(start, start + q.limit);
      const last = start + q.limit < all.length ? items.at(-1) : undefined;
      return { items, nextCursor: last ? S.encodeCursor(['name', last.id]) : null };
    }),
  },
  runs: {
    create: os.runs.create.handler(async ({ input: { body }, context: c }) => {
      const tok = await authApiToken(c, 'runs.create', { agentId: body.agentId });
      const idempotencyKey = readIdempotencyKey(c);
      return submitExternalRun(c, {
        principal: requireUser(c),
        sourceKind: 'api_token',
        sourceId: tok.id,
        idempotencyKey,
        maxConcurrentRuns: tok.maxConcurrentRuns,
        run: body,
        action: 'integration.api_run.submitted',
        auditInput: { agentId: body.agentId, tokenId: tok.id, idempotent: idempotencyKey !== undefined },
      });
    }),
    list: os.runs.list.handler(async ({ input: { query: q }, context: c }) => {
      const tok = await authApiToken(c, 'runs.read');
      const f1 = {
        ownerBusinessId: tok.ownerBusinessId,
        allowedAgentIds: tok.allowedAgentIds,
        limit: q.limit,
        ...cursorOption(q.cursor),
      };
      const f2 = {
        ...(q.agentId && { agentId: q.agentId }),
        ...(q.conversationId && { conversationId: q.conversationId }),
        ...(q.status && { status: q.status }),
      };
      return mapPage(await repo.runs.listExternalRuns(c.db, { ...f1, ...f2 }), (item) => ({
        ...item,
        costUsd: item.costUsd === null ? null : Number(item.costUsd),
        outputText: null,
        pendingAction: null,
      }));
    }),
    get: os.runs.get.handler(async ({ input: { params, query }, context: c }) => {
      const tok = await authApiToken(c, 'runs.read');
      const run = await authorizeExternalRun(c, tok, params.id, 'runs.read');
      const expand = parseExpand(query.expand);
      const [pendingAction, outputText, messages, outputs] = await Promise.all([
        S.isActiveRunStatus(run.status) ? repo.runs.getRunPendingAction(c.db, run.id) : null,
        repo.runs.getRunAssistantOutputText(c.db, run.id),
        expand.has('messages') ? repo.runs.listRunMessagesSummary(c.db, run.id) : undefined,
        expand.has('outputs') ? listRunOutputsForExternal(c, run) : undefined,
      ]);
      const costUsd = run.costUsd === null ? null : Number(run.costUsd);
      return { ...run, costUsd, pendingAction, outputText, ...(messages && { messages }), ...(outputs && { outputs }) };
    }),
    cancel: os.runs.cancel.handler(async ({ input: { params }, context: c }) => {
      const tok = await authApiToken(c, 'runs.cancel');
      const run = await authorizeExternalRun(c, tok, params.id, 'runs.cancel');
      const res = S.isActiveRunStatus(run.status) ? await cancelAgentRun(c, run.id) : null;
      if (res !== null) await auditRun(c, 'cancelled', run.id, { tokenId: tok.id });
      const latest = res === 'queued' ? await repo.chat.getRun(c.db, run.id) : run;
      return {
        id: run.id,
        status: latest?.status ?? (res === 'queued' ? 'cancelled' : run.status),
        cancelled: res !== null,
      };
    }),
    addInstruction: os.runs.addInstruction.handler(async ({ input: { params, body }, context: c }) => {
      const tok = await authApiToken(c, 'runs.create');
      const run = await authorizeExternalRun(c, tok, params.id, 'runs.read');
      if (!S.isActiveRunStatus(run.status)) fail('CONFLICT', '运行已结束，不能追加指令');
      const policy = await checkPromptPolicy(c, {
        actor: tok.ownerBusinessId,
        agentId: run.agentId,
        runId: run.id,
        conversationId: run.conversationId,
        origin: 'external',
        sourceId: `instruction:${run.id}:${c.requestId}`,
        texts: [body.content],
        payload: ([text]) => ({ data: text, binding: { runId: run.id, content: text } }),
      });
      const fallbackDestination = providerRouteDestination(envProviderDestination(c.config.ANTHROPIC_BASE_URL));
      const ins = { runId: run.id, body: policy.payload, createdBy: tok.ownerBusinessId, fallbackDestination };
      const apr = policy.approvalId !== null ? { consumePolicyApprovalId: policy.approvalId } : {};
      const created = requireFound(await repo.runs.createExternalRunInstruction(c.db, { ...ins, ...apr }), 'run');
      await auditIntegration(c, 'run.instruction_added', run.id, { instructionId: created.id, tokenId: tok.id });
      return created;
    }),
  },
});
