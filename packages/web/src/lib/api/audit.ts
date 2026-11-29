import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import { type ApiOutput, byOptQuery, nativeRequest, querySearch } from './shared.js';

type AuditList = ApiOutput<ApiClient['audit']['list']>;
export type AuditEntry = AuditList['items'][number];
export type AuditStatus = AuditEntry['status'];
export type AuditQuery = Omit<Parameters<ApiClient['audit']['list']>[0]['query'], 'limit'> & {
  limit?: number;
};

export default {
  audit: byOptQuery<AuditQuery, AuditList>(rpc.audit.list),
  exportAudit: ({ action, status, target, actor, actorKind, since }: AuditQuery = {}) =>
    nativeRequest<{ format: string; exportedAt: string; items: AuditEntry[] }>(
      `/audit/export${querySearch({ action, status, target, actor, actorKind, since })}`,
    ),
  verifyAudit: byOptQuery(rpc.audit.verify),
};
