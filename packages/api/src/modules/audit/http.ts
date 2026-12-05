import { fail } from '@agentport/core';
import { repo } from '@agentport/db';
import type { AuditActorKind, AuditStatus } from '@agentport/shared';
import type { Hono } from 'hono';
import { attachmentResponse } from '../../http/attachment.js';
import { type HttpEnv, requestContext } from '../../http/context.js';
import { INVALID_REQUEST_FALLBACK_MESSAGE } from '../../http/errors.js';
import { access } from '../../http/middleware.js';
import { auditExportQuerySchema } from '../../http/native-schemas.js';
import { invalidCursor, requireCursorPage } from '../../http/pagination.js';
import { isoDates, omitIso } from '../../lib/iso.js';

export const toAuditItem = (row: repo.ops.AuditEntry) =>
  omitIso(row, ['chainSeq', 'prevHash', 'hash']);

export function auditOptions(q: {
  action?: string | undefined;
  status?: AuditStatus | undefined;
  target?: string | undefined;
  actor?: string | undefined;
  actorKind?: AuditActorKind | undefined;
  since?: string | undefined;
  limit?: number | undefined;
  before?: string | undefined;
  cursor?: string | undefined;
}): repo.ops.AuditQuery {
  return {
    ...(q.action && { action: q.action }),
    ...(q.status && { status: q.status }),
    ...(q.target && { target: q.target }),
    ...(q.actor && { actor: q.actor }),
    ...(q.actorKind && { actorKind: q.actorKind }),
    ...(q.since !== undefined && { since: new Date(q.since) }),
    ...(q.limit !== undefined && { limit: q.limit }),
    ...(q.before !== undefined && { before: new Date(q.before) }),
    ...(q.cursor !== undefined && { beforeId: q.cursor }),
  };
}

export function registerAuditHttp(app: Hono<HttpEnv>): void {
  app.get(
    '/api/audit/export',
    access({ kind: 'permission', permissionId: 'audit.read' }),
    async (c) => {
      const ctx = requestContext(c);
      const parsed = auditExportQuerySchema.safeParse(
        Object.fromEntries(new URL(ctx.request.url).searchParams),
      );
      if (!parsed.success)
        fail('INVALID_INPUT', parsed.error.issues[0]?.message ?? INVALID_REQUEST_FALLBACK_MESSAGE);
      const q = parsed.data;

      if (q.format === 'ndjson') {
        if (q.cursor !== undefined)
          fail('INVALID_INPUT', 'NDJSON 导出不支持 cursor 游标，请改用 afterSeq', {
            path: '/cursor',
          });
        const chain = await repo.audit.listAudit(ctx.db, {
          ...auditOptions(q),
          order: 'asc',
          ...(q.afterSeq !== undefined && { afterSeq: q.afterSeq }),
        });
        if (chain === null) invalidCursor();
        const lines = chain.map((r) => JSON.stringify(isoDates(r))).join('\n');
        const res = attachmentResponse(
          lines ? `${lines}\n` : '',
          'audit.ndjson',
          'application/x-ndjson; charset=utf-8',
        );
        const last = chain.at(-1);
        if (last) res.headers.set('x-next-after-seq', String(last.chainSeq));
        return res;
      }

      const page = requireCursorPage(await repo.audit.listAuditPage(ctx.db, auditOptions(q)));
      if (page.nextCursor !== null)
        fail('CONFLICT', `审计记录超过 ${q.limit} 条，请先按目标或动作缩小范围后再导出`);
      return attachmentResponse(
        JSON.stringify({
          format: 'agentport/audit@1',
          exportedAt: new Date().toISOString(),
          items: page.items.map(toAuditItem),
        }),
        'audit.json',
        'application/json; charset=utf-8',
      );
    },
  );
}
