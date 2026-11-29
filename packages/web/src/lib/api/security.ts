import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import { type ApiOutput, byBody, byId, byIdBody, byQuery } from './shared.js';

export type SecurityEventQuery = Omit<
  Parameters<ApiClient['security']['events']['list']>[0]['query'],
  'limit'
> & { limit?: number };
type SecurityApprovalQuery = Omit<
  Parameters<ApiClient['security']['approvals']['list']>[0]['query'],
  'limit'
> & { limit?: number };
type SecurityViolationQuery = Omit<
  Parameters<ApiClient['security']['violations']['list']>[0]['query'],
  'limit'
> & { limit?: number };

export default {
  securityPolicies: () => rpc.security.policies.list(),
  createSecurityPolicy: byBody(rpc.security.policies.create),
  updateSecurityPolicy: byIdBody(rpc.security.policies.update),
  deleteSecurityPolicy: byId(rpc.security.policies.remove),
  securityEvents: byQuery<SecurityEventQuery, ApiOutput<ApiClient['security']['events']['list']>>(
    rpc.security.events.list,
  ),
  securityApprovals: byQuery<
    SecurityApprovalQuery,
    ApiOutput<ApiClient['security']['approvals']['list']>
  >(rpc.security.approvals.list),
  decideSecurityApproval: byIdBody(rpc.security.approvals.decide),
  securityViolations: byQuery<
    SecurityViolationQuery,
    ApiOutput<ApiClient['security']['violations']['list']>
  >(rpc.security.violations.list),
  updateSecurityViolation: byIdBody(rpc.security.violations.update),
};
