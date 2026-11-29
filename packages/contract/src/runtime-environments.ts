import * as s from '@agentport/shared';
import { z } from 'zod';
import { reqId, scope } from './base.js';

const versionParams = z.object({ id: reqId, versionId: reqId });
const envs = scope({ prefix: '/runtime-environments' });
const item = envs.with({ prefix: '/{id}', params: s.idParams });

export const runtimeEnvironmentsContract = {
  list: envs.get('', 'runtime_environments.read', s.cursorPageSchema(s.runtimeEnvironmentSchema), {
    query: s.pageQuerySchema,
  }),
  create: envs.created('', 'runtime_environments.create', s.runtimeEnvironmentSchema, {
    errors: ['CONFLICT'],
    body: s.runtimeEnvironmentInputSchema,
  }),
  detail: item.get('', 'runtime_environments.read', s.runtimeEnvironmentSchema),
  update: item.patch('', 'runtime_environments.update', s.runtimeEnvironmentSchema, {
    errors: ['CONFLICT'],
    body: s.runtimeEnvironmentPatchSchema,
  }),
  remove: item.delVoid('', 'runtime_environments.delete', { errors: ['CONFLICT'] }),
  versions: item.get(
    '/versions',
    'runtime_environments.read',
    z.array(s.runtimeEnvironmentVersionSummarySchema),
  ),
  build: item.accepted(
    '/versions',
    'runtime_environments.build',
    s.runtimeEnvironmentVersionSchema,
  ),
  versionDetail: item.get(
    '/versions/{versionId}',
    'runtime_environments.read',
    s.runtimeEnvironmentVersionSchema,
    { params: versionParams },
  ),
  publish: item.put('/online-version', 'runtime_environments.publish', s.runtimeEnvironmentSchema, {
    errors: ['CONFLICT'],
    body: s.runtimeEnvironmentOnlineVersionInputSchema,
  }),
};
