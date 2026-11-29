import type { ConnectorCatalogItem, PluginInput, PluginWithAgentCount } from '@agentport/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { api } from '../api.js';
import { AGENTS_QUERY_KEY } from './agents.js';
import { mut, pairMut, qry, useFlatCursor } from './client.js';

export const pluginKeys = {
  all: ['plugins'] as const,
  detail: (id: string) => ['plugins', id] as const,
  native: ['plugins-native'] as const,
};
const k = pluginKeys;

export const pluginQuery = (id: string) =>
  queryOptions<PluginWithAgentCount>({ queryKey: k.detail(id), queryFn: () => api.plugin(id) });

export const connectorCatalogQuery = queryOptions<ConnectorCatalogItem[]>({
  queryKey: ['connector-catalog'],
  queryFn: api.connectorCatalog,
  staleTime: 5 * 60_000,
});

export const usePlugins = (options: { enabled?: boolean | undefined } = {}) =>
  useFlatCursor(k.all, (c) => api.plugins(c === undefined ? {} : { cursor: c }), {
    enabled: options.enabled ?? true,
  });
export const usePlugin = (id: string) => useQuery(pluginQuery(id));
export const useNativePlugins = qry(k.native, api.nativePlugins);
export const useUpdatePlugin = mut(
  (v: { id: string; input: Partial<PluginInput>; expectedUpdatedAt?: string }) =>
    api.updatePlugin(v.id, v.input, v.expectedUpdatedAt),
  [k.all],
);
export const useImportPlugin = pairMut('file', 'slug', api.importPlugin, [k.all]);
export const useInstallNativePlugin = mut(api.installNativePlugin, [k.native, k.all]);
export const useImportNativePlugin = mut(api.importNativePlugin, [k.native, k.all]);
export const useDeletePlugin = mut(api.deletePlugin, [k.all, AGENTS_QUERY_KEY]);
