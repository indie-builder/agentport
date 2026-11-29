import * as s from '@agentport/shared';
import { z } from 'zod';
import { emptyInput, paged, pageQ, scope, statusBody } from './base.js';

const patchSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  description: z.string().max(500).optional(),
  version: z.string().max(64).optional(),
  expectedUpdatedAt: s.expectedUpdatedAtSchema,
});
const nativeBody = z.object({
  plugin: s.pluginSchema,
  warnings: z.array(z.string()),
  reused: z.boolean(),
});
const nativeResult = z.union([statusBody(200, nativeBody), statusBody(201, nativeBody)]);

const plugins = scope({ prefix: '/plugins' });
const item = plugins.with({ prefix: '/{id}', params: s.idParams });

export const pluginsContract = {
  list: plugins.get('', 'plugins.read', paged(s.pluginWithAgentCountSchema), { query: pageQ }),
  native: plugins.get(
    '/native',
    'plugins.read',
    z.object({
      installed: z.array(s.nativeInstalledPluginSchema.extend({ imported: z.boolean() })),
    }),
    { input: emptyInput },
  ),
  install: plugins.created('/install', 'plugins.install', nativeResult, {
    outputStructure: 'detailed',
    errors: ['CONFLICT'],
    body: s.nativePluginInstallInputSchema,
  }),
  importNative: plugins.created('/native/import', 'plugins.import', nativeResult, {
    outputStructure: 'detailed',
    errors: ['CONFLICT'],
    body: s.nativePluginImportInputSchema,
  }),
  get: item.get('', 'plugins.read', s.pluginWithAgentCountSchema),
  update: item.patch('', 'plugins.update', s.pluginSchema, {
    errors: ['CONFLICT', 'CONFLICT_STALE'],
    body: patchSchema,
  }),
  delete: item.delVoid('', 'plugins.delete'),
};
