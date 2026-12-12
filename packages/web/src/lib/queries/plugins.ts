import type * as S from '@agentport/shared';
import { useQuery } from '@tanstack/react-query';

import { nativeRequest } from '../api.js';
import { rpc } from '../orpc.js';
import * as F from './_factory.js';

const ALL = ['plugins'] as const;
const NATIVE = ['plugins-native'] as const;
const p = rpc.plugins;
const both = [NATIVE, ALL] as const;

export const pluginQuery = (id: string) =>
  F.qO<S.PluginWithAgentCount>(['plugins', id], () => p.get({ params: { id } }));
export const connectorCatalogQuery = F.qO(['connector-catalog'], () => rpc.servers.catalog(), F.M5);
export const usePlugins = (o: { enabled?: boolean | undefined } = {}) =>
  F.usePage(ALL, p.list, 0, {}, { enabled: o.enabled ?? true, select: F.flat });
export const usePlugin = (id: string) => useQuery(pluginQuery(id));
export const useNativePlugins = F.sQ(NATIVE, () => p.native({}));
export const useUpdatePlugin = F.mut(
  (v: { id: string; input: Partial<S.PluginInput>; expectedUpdatedAt?: string }) => p.update(F.verBody(v)),
  [ALL],
);
export const useImportPlugin = F.mut(
  ({ file, slug }: { file: Blob; slug: string }) =>
    nativeRequest<{ plugin: S.Plugin; warnings: string[] }>(`/plugins/import?slug=${encodeURIComponent(slug)}`, {
      method: 'POST',
      body: file,
    }),
  [ALL],
);
export const useInstallNativePlugin = F.mut(
  async (body: S.NativePluginInstallInput) => (await p.install({ body })).body,
  both,
);
export const useImportNativePlugin = F.mut(
  async (body: S.NativePluginImportInput) => (await p.importNative({ body })).body,
  both,
);
export const useDeletePlugin = F.idM(p.delete, [ALL, F.AGENTS_QUERY_KEY]);
