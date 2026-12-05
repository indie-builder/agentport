import type * as S from '@agentport/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { nativeRequest } from '../api.js';
import { rpc } from '../orpc.js';
import * as F from './_factory.js';

const pluginKeys = {
  all: ['plugins'] as const,
  detail: (id: string) => ['plugins', id] as const,
  native: ['plugins-native'] as const,
};
const p = rpc.plugins;
const both = [pluginKeys.native, pluginKeys.all] as const;

export const pluginQuery = (id: string) =>
  queryOptions<S.PluginWithAgentCount>({
    queryKey: pluginKeys.detail(id),
    queryFn: () => p.get({ params: { id } }),
  });
export const connectorCatalogQuery = queryOptions({
  queryKey: ['connector-catalog'],
  queryFn: () => rpc.servers.catalog(),
  staleTime: 5 * 60_000,
});
export const usePlugins = (o: { enabled?: boolean | undefined } = {}) =>
  F.useFlat(pluginKeys.all, (c) => p.list({ query: c ? { cursor: c } : {} }), {
    enabled: o.enabled ?? true,
  });
export const usePlugin = (id: string) => useQuery(pluginQuery(id));
export const useNativePlugins = (enabled = true) =>
  F.useQ(pluginKeys.native, () => p.native({}), { enabled });
export const useUpdatePlugin = F.mut(
  (v: { id: string; input: Partial<S.PluginInput>; expectedUpdatedAt?: string }) =>
    p.update({
      params: { id: v.id },
      body: {
        ...v.input,
        ...(v.expectedUpdatedAt ? { expectedUpdatedAt: v.expectedUpdatedAt } : {}),
      },
    }),
  [pluginKeys.all],
);
export const useImportPlugin = F.mut(
  (v: { file: Blob; slug: string }) =>
    nativeRequest<{ plugin: S.Plugin; warnings: string[] }>(
      `/plugins/import?slug=${encodeURIComponent(v.slug)}`,
      { method: 'POST', body: v.file },
    ),
  [pluginKeys.all],
);
export const useInstallNativePlugin = F.mut(
  async (body: S.NativePluginInstallInput) => (await p.install({ body })).body,
  both,
);
export const useImportNativePlugin = F.mut(
  async (body: S.NativePluginImportInput) => (await p.importNative({ body })).body,
  both,
);
export const useDeletePlugin = F.idM(p.delete, [pluginKeys.all, F.AGENTS_QUERY_KEY]);
