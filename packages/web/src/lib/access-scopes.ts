import { ACCESS_SCOPES, type AccessScope } from '@agentport/shared';

export const SCOPE_LABELS = Object.fromEntries(ACCESS_SCOPES.map((s) => [s.id, s.label])) as Record<
  AccessScope,
  string
>;
export const SCOPE_ORDER: readonly AccessScope[] = ACCESS_SCOPES.map((s) => s.id);
