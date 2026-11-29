import type {
  ApiTool,
  ApiToolInput,
  ConnectorCatalogItem,
  CursorPage,
  MarketView,
  PluginWithAgentCount,
  Server,
  ServerInput,
  Skill,
  SkillFile,
  SkillWithAgentCount,
} from '@agentport/shared';
import { type InfiniteData, type QueryClient, queryOptions, useQuery } from '@tanstack/react-query';
import { ApiError, api } from '../api.js';
import { toast, toastError, toastSuccess } from '../toast.js';
import { useDebouncedValue } from '../use-debounced-value.js';
import {
  AGENT_OPTIONS_QUERY_KEY,
  AGENTS_QUERY_KEY,
  argQ,
  flatQ,
  idQ,
  mapCursorItems,
  mut,
  OVERVIEW_QUERY_KEY,
  optimistic,
  pairMut,
  qry,
  SERVERS_QUERY_KEY,
  SKILLS_QUERY_KEY,
  scopedMut,
  updateMut,
  useFlatCursor,
  useMut,
  useQ,
} from './client.js';

export { SERVERS_QUERY_KEY, SKILLS_QUERY_KEY };

// plugins & connectors
export const pluginKeys = {
  all: ['plugins'] as const,
  detail: (id: string) => ['plugins', id] as const,
  native: ['plugins-native'] as const,
};

export const pluginQuery = (id: string) =>
  queryOptions<PluginWithAgentCount>({
    queryKey: pluginKeys.detail(id),
    queryFn: () => api.plugin(id),
  });

export const connectorCatalogQuery = queryOptions<ConnectorCatalogItem[]>({
  queryKey: ['connector-catalog'],
  queryFn: api.connectorCatalog,
  staleTime: 5 * 60_000,
});

export const usePlugins = (options: { enabled?: boolean | undefined } = {}) =>
  useFlatCursor(pluginKeys.all, (c) => api.plugins(c === undefined ? {} : { cursor: c }), {
    enabled: options.enabled ?? true,
  });
export const usePlugin = (id: string) => useQuery(pluginQuery(id));
export const useNativePlugins = qry(pluginKeys.native, api.nativePlugins);
export const useUpdatePlugin = updateMut(api.updatePlugin, [pluginKeys.all]);
export const useImportPlugin = pairMut('file', 'slug', api.importPlugin, [pluginKeys.all]);
export const useInstallNativePlugin = mut(api.installNativePlugin, [
  pluginKeys.native,
  pluginKeys.all,
]);
export const useImportNativePlugin = mut(api.importNativePlugin, [
  pluginKeys.native,
  pluginKeys.all,
]);
export const useDeletePlugin = mut(api.deletePlugin, [pluginKeys.all, AGENTS_QUERY_KEY]);

// skills
const sk = {
  all: SKILLS_QUERY_KEY,
  list: (status: string | undefined) => [...SKILLS_QUERY_KEY, status ?? 'all'] as const,
  files: (skillId: string) => ['skill-files', skillId] as const,
  market: (view: MarketView, query: string) => ['market-skills', view, query] as const,
};

export const useSkillDraftFromRun = mut(api.skillDraftFromRun, [sk.all]);
export const useSkills = (
  opts: { status?: Skill['status'] | undefined; enabled?: boolean | undefined } = {},
) =>
  useFlatCursor(
    sk.list(opts.status),
    (c) =>
      api.skills({
        ...(opts.status === undefined ? {} : { status: opts.status }),
        ...(c === undefined ? {} : { cursor: c }),
      }),
    { enabled: opts.enabled ?? true },
  );
export const useCreateSkill = mut(api.createSkill, [sk.all]);
export const useImportSkillFile = mut(api.importSkillFile, [sk.all]);

export function useMarketSkills(view: MarketView, query: string) {
  const settled = useDebouncedValue(query.trim(), 300);
  const result = useQ(
    sk.market(view, settled),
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
      { queryKey: sk.all },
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
    return [sk.all];
  },
  { onError: toastError },
);

export const useUpdateSkill = updateMut(api.updateSkill, [sk.all], {
  onError: (err, _v, _c, client) => {
    if (err instanceof ApiError && err.code === 'CONFLICT_STALE')
      void client.invalidateQueries({ queryKey: sk.all });
  },
});
export const useSubmitSkill = mut(api.submitSkill, [sk.all, AGENT_OPTIONS_QUERY_KEY]);
export const useApproveSkill = mut(api.approveSkill, [sk.all, AGENT_OPTIONS_QUERY_KEY]);
export const useRejectSkill = pairMut('id', 'note', api.rejectSkill, [
  sk.all,
  AGENT_OPTIONS_QUERY_KEY,
]);
export const useDeleteSkill = mut(api.deleteSkill, [sk.all, AGENTS_QUERY_KEY]);
export const useSkillFiles = argQ(sk.files, api.skillFiles);

export const useWriteSkillFile = (id: string) =>
  useMut(
    (v: { path: string; content: string }) => api.writeSkillFile(id, v.path, v.content),
    undefined,
    {
      onSuccess: (saved, _v, _c, client) => {
        const filesKey = sk.files(id);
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
    const filesKey = sk.files(id);
    client.setQueryData<SkillFile[]>(filesKey, (c) => (c ? c.filter((f) => f.path !== path) : c));
    void client.invalidateQueries({ queryKey: filesKey, refetchType: 'active' });
  },
}));

// servers & tools
const svk = {
  all: SERVERS_QUERY_KEY,
  tools: (id: string) => ['tools', id] as const,
  impact: (id: string) => ['server-impact', id] as const,
  token: (id: string) => ['server-token', id] as const,
};
type ServerPages = InfiniteData<CursorPage<Server>, string | undefined>;

export const toolsQuery = (serverId: string) =>
  queryOptions({
    queryKey: svk.tools(serverId),
    queryFn: () => api.tools(serverId),
    staleTime: 60_000,
  });

export const useServers = flatQ(svk.all, api.servers);
export const useTools = idQ(svk.tools, api.tools, { staleTime: 60_000 });
export const useServerImpact = argQ(svk.impact, api.serverImpact, {
  staleTime: 0,
  refetchOnMount: 'always',
});
export const useServerToken = argQ(svk.token, api.serverToken, { staleTime: 0 });

export const useUpdateServer = updateMut(
  api.updateServer,
  undefined,
  optimistic<ServerPages, { id: string; input: Partial<ServerInput>; expectedUpdatedAt?: string }>(
    svk.all,
    (o, { id, input }) =>
      mapCursorItems(o, (items) =>
        items.map((s) => (s.id === id ? ({ ...s, ...input } as Server) : s)),
      ),
    { settle: [svk.all, OVERVIEW_QUERY_KEY] },
  ),
);

export const useCreateServer = mut(api.createServer, [svk.all, OVERVIEW_QUERY_KEY]);
export const useDeleteServer = mut(
  api.deleteServer,
  undefined,
  optimistic<ServerPages, string>(
    svk.all,
    (o, id) => mapCursorItems(o, (items) => items.filter((s) => s.id !== id)),
    { settle: [svk.all, AGENTS_QUERY_KEY, OVERVIEW_QUERY_KEY] },
  ),
);
export const useTestServer = mut(
  (v: { id: string; runtimeEnvironmentId?: string | null }) =>
    api.testServer(v.id, v.runtimeEnvironmentId),
  [svk.all],
);
export const useImportMcpFile = mut(api.importMcpFile, [svk.all]);
export const useRotateServerToken = (id: string) =>
  useMut(
    () => api.rotateServerToken(id),
    (data, _v, client) => {
      client.setQueryData(svk.token(id), data);
      return [svk.all];
    },
  );
export const useBatchSetToolsEnabled = (id: string) =>
  useMut(
    (v: { toolIds: string[]; enabled: boolean }) =>
      api.batchSetToolsEnabled(id, v.toolIds, v.enabled),
    [svk.tools(id)],
  );
export const useTestInvokeTool = (id: string) =>
  useMut((v: { toolId: string; args: Record<string, unknown> }) =>
    api.testInvokeTool(id, v.toolId, v.args),
  );
export const useCreateTool = scopedMut(api.createTool, (id) => [svk.tools(id)]);
export const usePreviewOpenApi = scopedMut(api.previewOpenApiTools);
export const useImportOpenApi = (id: string) =>
  useMut(
    (v: { spec: string; selectedNames: string[] }) =>
      api.importOpenApiTools(id, v.spec, v.selectedNames),
    [svk.tools(id)],
  );

const updateToolCache = (id: string) => (tool: ApiTool, _v: unknown, client: QueryClient) => {
  client.setQueryData<ApiTool[]>(svk.tools(id), (o) =>
    o?.map((item) => (item.id === tool.id ? tool : item)),
  );
  return [svk.tools(id)];
};

export const useSetToolEnabled = (id: string) =>
  useMut(
    (v: { toolId: string; enabled?: boolean; approvalMode?: ApiTool['approvalMode'] }) =>
      api.updateTool(id, v.toolId, {
        ...(v.enabled === undefined ? {} : { enabled: v.enabled }),
        ...(v.approvalMode === undefined ? {} : { approvalMode: v.approvalMode }),
      }),
    updateToolCache(id),
  );
export const useUpdateTool = (id: string) =>
  useMut(
    (v: { toolId: string; patch: Partial<ApiToolInput> & { enabled?: boolean } }) =>
      api.updateTool(id, v.toolId, v.patch),
    updateToolCache(id),
  );
export const useDeleteTool = scopedMut(api.deleteTool, undefined, (id) =>
  optimistic<ApiTool[], string>(svk.tools(id), (o, toolId) => o?.filter((t) => t.id !== toolId), {
    settle: [svk.tools(id)],
  }),
);
