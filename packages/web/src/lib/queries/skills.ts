import type {
  CursorPage,
  MarketView,
  Skill,
  SkillFile,
  SkillInput,
  SkillWithAgentCount,
} from '@agentport/shared';
import type { InfiniteData } from '@tanstack/react-query';
import { ApiError, api } from '../api.js';
import { toast, toastError, toastSuccess } from '../toast.js';
import { useDebouncedValue } from '../use-debounced-value.js';
import { AGENT_OPTIONS_QUERY_KEY, AGENTS_QUERY_KEY } from './agents.js';
import { mut, pairMut, scopedMut, useFlatCursor, useMut, useQ } from './client.js';

export const SKILLS_QUERY_KEY = ['skills'] as const;
const k = {
  all: SKILLS_QUERY_KEY,
  list: (status: string | undefined) => [...SKILLS_QUERY_KEY, status ?? 'all'] as const,
  files: (skillId: string) => ['skill-files', skillId] as const,
  market: (view: MarketView, query: string) => ['market-skills', view, query] as const,
};

export const useSkillDraftFromRun = mut(api.skillDraftFromRun, [k.all]);
export const useSkills = (
  opts: { status?: Skill['status'] | undefined; enabled?: boolean | undefined } = {},
) =>
  useFlatCursor(
    k.list(opts.status),
    (c) =>
      api.skills({
        ...(opts.status === undefined ? {} : { status: opts.status }),
        ...(c === undefined ? {} : { cursor: c }),
      }),
    { enabled: opts.enabled ?? true },
  );
export const useCreateSkill = mut(api.createSkill, [k.all]);
export const useImportSkillFile = mut(api.importSkillFile, [k.all]);

export function useMarketSkills(view: MarketView, query: string) {
  const settled = useDebouncedValue(query.trim(), 300);
  const result = useQ(
    k.market(view, settled),
    ({ signal }) => api.marketSkills({ view, ...(settled === '' ? {} : { q: settled }) }, signal),
    { enabled: settled.length === 0 || settled.length >= 2, staleTime: 5 * 60_000 },
  );
  return { ...result, isDebouncing: settled !== query.trim() };
}

export const useInstallMarketSkill = mut(
  api.installMarketSkill,
  ({ skill, warnings }, _v, client) => {
    toastSuccess(`已安装「${skill.name}」`);
    for (const warning of warnings) toast.info(warning);
    client.setQueriesData<InfiniteData<CursorPage<SkillWithAgentCount>>>(
      { queryKey: k.all },
      (o) => {
        const first = o?.pages[0];
        return !o || !first
          ? o
          : {
              ...o,
              pages: [
                { ...first, items: [{ ...skill, agentCount: 0 }, ...first.items] },
                ...o.pages.slice(1),
              ],
            };
      },
    );
    return [k.all];
  },
  { onError: toastError },
);

export const useUpdateSkill = mut(
  (v: { id: string; input: Partial<SkillInput>; expectedUpdatedAt?: string }) =>
    api.updateSkill(v.id, v.input, v.expectedUpdatedAt),
  [k.all],
  {
    onError: (err, _v, _c, client) => {
      if (err instanceof ApiError && err.code === 'CONFLICT_STALE')
        void client.invalidateQueries({ queryKey: k.all });
    },
  },
);
export const useSubmitSkill = mut(api.submitSkill, [k.all, AGENT_OPTIONS_QUERY_KEY]);
export const useApproveSkill = mut(api.approveSkill, [k.all, AGENT_OPTIONS_QUERY_KEY]);
export const useRejectSkill = pairMut('id', 'note', api.rejectSkill, [
  k.all,
  AGENT_OPTIONS_QUERY_KEY,
]);
export const useDeleteSkill = mut(api.deleteSkill, [k.all, AGENTS_QUERY_KEY]);
export const useSkillFiles = (id: string, enabled = true) =>
  useQ(k.files(id), () => api.skillFiles(id), { enabled });

export const useWriteSkillFile = (id: string) =>
  useMut(
    (v: { path: string; content: string }) => api.writeSkillFile(id, v.path, v.content),
    undefined,
    {
      onSuccess: (saved, _v, _c, client) => {
        const filesKey = k.files(id);
        client.setQueryData<SkillFile[]>(filesKey, (c) =>
          c
            ? c.some((f) => f.path === saved.path)
              ? c.map((f) => (f.path === saved.path ? saved : f))
              : [...c, saved]
            : c,
        );
        void client.invalidateQueries({ queryKey: filesKey, refetchType: 'none' });
      },
    },
  );

export const useDeleteSkillFile = scopedMut(api.deleteSkillFile, undefined, (id) => ({
  onSuccess: (_d, path, _c, client) => {
    const filesKey = k.files(id);
    client.setQueryData<SkillFile[]>(filesKey, (c) => (c ? c.filter((f) => f.path !== path) : c));
    void client.invalidateQueries({ queryKey: filesKey, refetchType: 'active' });
  },
}));
