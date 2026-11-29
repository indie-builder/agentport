import type { Plugin, PluginInput } from '@agentport/shared';
import type { ApiClient } from '../orpc.js';
import { rpc } from '../orpc.js';
import { byId, byOptQuery, nativeRequest, withUpdatedAt } from './shared.js';

export default {
  plugins: byOptQuery(rpc.plugins.list),
  plugin: byId(rpc.plugins.get),
  updatePlugin: (id: string, input: Partial<PluginInput>, expectedUpdatedAt?: string) =>
    rpc.plugins.update({ params: { id }, body: withUpdatedAt(input, expectedUpdatedAt) }),
  deletePlugin: byId(rpc.plugins.delete),
  importPlugin: (file: Blob, slug: string, signal?: AbortSignal) =>
    nativeRequest<{ plugin: Plugin; warnings: string[] }>(
      `/plugins/import?slug=${encodeURIComponent(slug)}`,
      { method: 'POST', body: file, signal },
    ),
  nativePlugins: () => rpc.plugins.native({}),
  installNativePlugin: async (body: Parameters<ApiClient['plugins']['install']>[0]['body']) =>
    (await rpc.plugins.install({ body })).body,
  importNativePlugin: async (body: Parameters<ApiClient['plugins']['importNative']>[0]['body']) =>
    (await rpc.plugins.importNative({ body })).body,
};
