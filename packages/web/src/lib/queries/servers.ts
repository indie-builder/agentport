import type { ApiTool, ApiToolInput, CursorPage, Server, ServerInput } from '@agentport/shared';
import { type InfiniteData, type QueryClient, queryOptions } from '@tanstack/react-query';
import { api } from '../api.js';
import { AGENTS_QUERY_KEY } from './agents.js';
import { flatQ, idQ, mapCursorItems, mut, optimistic, scopedMut, useMut, useQ } from './client.js';
import { OVERVIEW_QUERY_KEY } from './platform.js';

export const SERVERS_QUERY_KEY = ['servers'] as const;
const k = {
  all: SERVERS_QUERY_KEY,
  tools: (id: string) => ['tools', id] as const,
  impact: (id: string) => ['server-impact', id] as const,
  token: (id: string) => ['server-token', id] as const,
};
type ServerPages = InfiniteData<CursorPage<Server>, string | undefined>;

export const toolsQuery = (serverId: string) =>
  queryOptions({
    queryKey: k.tools(serverId),
    queryFn: () => api.tools(serverId),
    staleTime: 60_000,
  });

export const useServers = flatQ(k.all, api.servers);
export const useTools = (id: string | null) => idQ(k.tools, api.tools, { staleTime: 60_000 })(id);
export const useServerImpact = (id: string) =>
  useQ(k.impact(id), () => api.serverImpact(id), { staleTime: 0, refetchOnMount: 'always' });
export const useServerToken = (id: string) =>
  useQ(k.token(id), () => api.serverToken(id), { staleTime: 0 });

export const useUpdateServer = mut(
  (v: { id: string; input: Partial<ServerInput>; expectedUpdatedAt?: string }) =>
    api.updateServer(v.id, v.input, v.expectedUpdatedAt),
  undefined,
  optimistic<ServerPages, { id: string; input: Partial<ServerInput>; expectedUpdatedAt?: string }>(
    k.all,
    (o, { id, input }) =>
      mapCursorItems(o, (items) =>
        items.map((s) => (s.id === id ? ({ ...s, ...input } as Server) : s)),
      ),
    { settle: [k.all, OVERVIEW_QUERY_KEY] },
  ),
);

export const useCreateServer = mut(api.createServer, [k.all, OVERVIEW_QUERY_KEY]);
export const useDeleteServer = mut(
  api.deleteServer,
  undefined,
  optimistic<ServerPages, string>(
    k.all,
    (o, id) => mapCursorItems(o, (items) => items.filter((s) => s.id !== id)),
    { settle: [k.all, AGENTS_QUERY_KEY, OVERVIEW_QUERY_KEY] },
  ),
);
export const useTestServer = mut(
  (v: { id: string; runtimeEnvironmentId?: string | null }) =>
    api.testServer(v.id, v.runtimeEnvironmentId),
  [k.all],
);
export const useImportMcpFile = mut(api.importMcpFile, [k.all]);

export const useRotateServerToken = (id: string) =>
  useMut(
    () => api.rotateServerToken(id),
    (data, _v, client) => {
      client.setQueryData(k.token(id), data);
      return [k.all];
    },
  );
export const useBatchSetToolsEnabled = (id: string) =>
  useMut(
    (v: { toolIds: string[]; enabled: boolean }) =>
      api.batchSetToolsEnabled(id, v.toolIds, v.enabled),
    [k.tools(id)],
  );
export const useTestInvokeTool = (id: string) =>
  useMut((v: { toolId: string; args: Record<string, unknown> }) =>
    api.testInvokeTool(id, v.toolId, v.args),
  );
export const useCreateTool = scopedMut(api.createTool, (id) => [k.tools(id)]);
export const usePreviewOpenApi = scopedMut(api.previewOpenApiTools);
export const useImportOpenApi = (id: string) =>
  useMut(
    (v: { spec: string; selectedNames: string[] }) =>
      api.importOpenApiTools(id, v.spec, v.selectedNames),
    [k.tools(id)],
  );

const updateToolCache = (id: string) => (tool: ApiTool, _v: unknown, client: QueryClient) => {
  client.setQueryData<ApiTool[]>(k.tools(id), (o) =>
    o?.map((item) => (item.id === tool.id ? tool : item)),
  );
  return [k.tools(id)];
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
  optimistic<ApiTool[], string>(k.tools(id), (o, toolId) => o?.filter((t) => t.id !== toolId), {
    settle: [k.tools(id)],
  }),
);
