import { externalV1Contract } from '@agentport/contract';
import { envProviderDestination, fail, notFound, providerRouteDestination } from '@agentport/core';
import { repo } from '@agentport/db';
import * as S from '@agentport/shared';

import { accessFilter, requireUser } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext as Ctx } from '../../http/context.js';
import { readIdempotencyKey } from '../../http/idempotency.js';
import { routerFor } from '../../http/orpc.js';
import { collectPages, cursorOption, invalidCursor, requireCursorPage } from '../../http/pagination.js';
import { isoDates } from '../../lib/iso.js';
import { listWorkspaceOutputs } from '../../lib/outputs.js';
import { cancelAgentRun } from '../runs/cancel-run.js';
import { enforceContentPolicy } from '../security/policy-gate.js';
import { authApiToken, authorizeExternalRun, submitExternalRun } from './auth.js';

const os = routerFor(externalV1Contract);
const auditRun = domainAudit('agent.run');
const auditIntegration = domainAudit('integration');

const toExternalAgent = (a: {
  id: string;
  slug: string;
  name: string;
  description: string;
  role: string;
  updatedAt: Date;
}): S.ExternalAgent => ({
  id: a.id,
  slug: a.slug,
  name: a.name,
  description: a.description,
  role: a.role,
  updatedAt: a.updatedAt.toISOString(),
});

function parseExpand(expand: string | string[] | undefined): Set<string> {
  if (expand === undefined) return new Set();
  const raw = Array.isArray(expand) ? expand : expand.split(',');
  return new Set(raw.map((v) => v.trim()).filter(Boolean));
}

async function listRunOutputsForExternal(ctx: Ctx, run: { id: string; agentId: string; conversationId: string }) {
  const slug = await repo.agents.findAgentSlug(ctx.db, run.agentId);
  if (slug === null) return [];
  const files = await collectPages(
    (o) =>
      listWorkspaceOutputs(ctx, {
        slug,
        conversationId: run.conversationId,
        runId: run.id,
        limit: o.limit ?? 200,
        ...(o.cursor !== undefined ? { before: o.cursor } : {}),
      }),
    200,
  );
  return files.map(({ path, mediaType, size, sha256 }) => ({ path, mediaType, size, sha256 }));
}

export const v1Router = os.router({
  agents: {
    list: os.agents.list.handler(async ({ input: { query: q }, context: c }) => {
      const tok = await authApiToken(c, 'agents.read');
      const anchor = q.cursor === undefined ? undefined : S.decodeCursor(q.cursor, 2);
      if (q.cursor !== undefined && (!anchor?.[1] || anchor[0] !== 'name' || anchor.some((p) => p.includes('\0')))) {
        return invalidCursor();
      }
      const access = accessFilter(c, 'agents.read');
      if (tok.allowedAgentIds === null) {
        const page = requireCursorPage(
          await repo.agents.listAgents(c.db, {
            access,
            enabled: true,
            sort: 'name',
            limit: q.limit,
            ...(anchor ? { cursor: anchor[1], cursorSort: anchor[0] } : {}),
          }),
        );
        return { items: page.items.map(toExternalAgent), nextCursor: page.nextCursor };
      }
      const allowed = new Set(tok.allowedAgentIds);
      const all =
        allowed.size === 0
          ? []
          : (await repo.agents.listAgents(c.db, access, undefined, { enabled: true, sort: 'name' })).filter((a) =>
              allowed.has(a.id),
            );
      let startIndex = 0;
      if (anchor?.[1] !== undefined) {
        const idx = all.findIndex((a) => a.id === anchor[1]);
        if (idx === -1) return invalidCursor();
        startIndex = idx + 1;
      }
      const items = all.slice(startIndex, startIndex + q.limit);
      const last = startIndex + q.limit < all.length ? items.at(-1) : undefined;
      return {
        items: items.map(toExternalAgent),
        nextCursor: last ? S.encodeCursor(['name', last.id]) : null,
      };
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
      const page = requireCursorPage(
        await repo.runs.listExternalRuns(c.db, {
          ownerBusinessId: tok.ownerBusinessId,
          allowedAgentIds: tok.allowedAgentIds,
          ...(q.agentId !== undefined && { agentId: q.agentId }),
          ...(q.conversationId !== undefined && { conversationId: q.conversationId }),
          ...(q.status !== undefined && { status: q.status }),
          limit: q.limit,
          ...cursorOption(q.cursor),
        }),
      );
      return {
        items: page.items.map((item) =>
          isoDates(item, {
            costUsd: item.costUsd === null ? null : Number(item.costUsd),
            outputText: null,
            pendingAction: null,
          }),
        ),
        nextCursor: page.nextCursor,
      };
    }),
    get: os.runs.get.handler(async ({ input: { params, query }, context: c }) => {
      const tok = await authApiToken(c, 'runs.read');
      const run = await authorizeExternalRun(c, tok, params.id, 'runs.read');
      const expand = parseExpand(query.expand);
      const [pendingAction, outputText, messages, outputs] = await Promise.all([
        S.isActiveRunStatus(run.status) ? repo.runs.getRunPendingAction(c.db, run.id) : null,
        repo.runs.getRunAssistantOutputText(c.db, run.id),
        expand.has('messages')
          ? repo.runs.listRunMessagesSummary(c.db, run.id).then((rows) => rows.map((m) => isoDates(m)))
          : undefined,
        expand.has('outputs') ? listRunOutputsForExternal(c, run) : undefined,
      ]);
      return isoDates(run, {
        costUsd: run.costUsd === null ? null : Number(run.costUsd),
        pendingAction,
        outputText,
        ...(messages !== undefined && { messages }),
        ...(outputs !== undefined && { outputs }),
      });
    }),
    cancel: os.runs.cancel.handler(async ({ input: { params }, context: c }) => {
      const tok = await authApiToken(c, 'runs.cancel');
      const run = await authorizeExternalRun(c, tok, params.id, 'runs.cancel');
      const res = S.isActiveRunStatus(run.status) ? await cancelAgentRun(c, run.id) : null;
      if (res !== null) {
        await auditRun(c, 'cancelled', run.id, { tokenId: tok.id });
      }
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
      const policy = await enforceContentPolicy({
        db: c.db,
        log: c.log,
        requestId: c.requestId,
        actor: tok.ownerBusinessId,
        anthropicBaseUrl: c.config.ANTHROPIC_BASE_URL,
        agentId: run.agentId,
        runId: run.id,
        conversationId: run.conversationId,
        origin: 'external',
        sourceKind: 'run_prompt',
        sourceId: `instruction:${run.id}:${c.requestId}`,
        texts: [body.content],
        payload: ([text]) => ({ data: text, binding: { runId: run.id, content: text } }),
      });
      const created = await repo.runs.createExternalRunInstruction(c.db, {
        runId: run.id,
        body: policy.payload,
        createdBy: tok.ownerBusinessId,
        ...(policy.approvalId !== null ? { consumePolicyApprovalId: policy.approvalId } : {}),
        fallbackDestination: providerRouteDestination(envProviderDestination(c.config.ANTHROPIC_BASE_URL)),
      });
      if (!created) notFound('run');
      await auditIntegration(c, 'run.instruction_added', run.id, {
        instructionId: created.id,
        tokenId: tok.id,
      });
      return isoDates(created);
    }),
  },
});
