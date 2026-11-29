import type { AuthMe, PersonalRunListQuery } from '@agentport/shared';
import { ApiError, api } from '../api.js';
import { mut, qry, useFlatCursor, useQ } from './client.js';
import { meQuery } from './session.js';

const k = {
  sessions: ['me-sessions'] as const,
  outputShares: (cursor: string | null) => ['personal-output-shares', cursor] as const,
  outputSharesAll: ['personal-output-shares'] as const,
  usage: (days: number) => ['personal-usage', days] as const,
  runs: (q: PersonalRunListQuery) =>
    [
      'personal-runs',
      q.days,
      q.agentId ?? null,
      q.status ?? null,
      q.trigger ?? null,
      q.cursor ?? null,
    ] as const,
  conversations: (agentId: string | null) => ['personal-conversations', agentId] as const,
  workConversations: ['personal-work', 'conversations'] as const,
  workOutputs: ['personal-work', 'outputs'] as const,
};

export const useUpdatePersonalProfile = mut(api.updatePersonalProfile, (profile, _v, client) => {
  client.setQueryData<AuthMe>(meQuery.queryKey, (cur) =>
    cur?.authenticated ? { ...cur, user: { ...cur.user, name: profile.name } } : cur,
  );
  return [meQuery.queryKey];
});
export const usePersonalSessions = qry(k.sessions, ({ signal }) => api.meSessions(signal), {
  staleTime: 0,
  retry: (count, error) => !(error instanceof ApiError && error.status === 403) && count < 1,
});
export const useRevokePersonalSession = mut(api.revokeMeSession, [k.sessions]);
export const usePersonalOutputShares = (cursor: string | null, enabled = true) =>
  useQ(
    k.outputShares(cursor),
    ({ signal }) => api.personalOutputShares(cursor === null ? {} : { cursor }, signal),
    {
      enabled,
      staleTime: 0,
    },
  );
export const useRevokePersonalOutputShare = mut(api.revokePersonalOutputShare, [k.outputSharesAll]);
export const usePersonalUsage = (days: number, enabled = true) =>
  useQ(k.usage(days), ({ signal }) => api.personalUsage(days, signal), {
    enabled,
    staleTime: 15_000,
  });
export const usePersonalRuns = (query: PersonalRunListQuery, enabled = true) =>
  useQ(k.runs(query), ({ signal }) => api.personalRuns(query, signal), {
    enabled,
    staleTime: 5_000,
  });
export const usePersonalConversations = (agentId: string | null, enabled = true) =>
  useFlatCursor(
    k.conversations(agentId),
    (c, s) =>
      api.personalConversations(
        { ...(agentId === null ? {} : { agentId }), ...(c === undefined ? {} : { cursor: c }) },
        s,
      ),
    { enabled, staleTime: 0 },
  );
export const usePersonalWorkConversations = (enabled = true) =>
  useFlatCursor(
    k.workConversations,
    (c, s) =>
      api.personalConversations({ limit: 50, ...(c === undefined ? {} : { cursor: c }) }, s),
    { enabled, staleTime: 0 },
  );
export const usePersonalWorkOutputs = qry(
  k.workOutputs,
  ({ signal }) => api.personalOutputs({ limit: 50 }, signal),
  { staleTime: 0 },
);
