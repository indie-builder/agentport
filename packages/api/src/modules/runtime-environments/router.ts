import { runtimeEnvironmentsContract } from '@agentport/contract/runtime-environments';
import { BUILD_ENQUEUE_FAILED_MESSAGE, NOT_FOUND_MESSAGES, notFound } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  type PermissionId,
  type ResourceAccessLevel,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  runtimeBuildEnqueueOptions,
} from '@agentport/shared';

import { requireResource, requireUser, resourceAccessFilter } from '../../http/access.js';
import { domainAudit } from '../../http/audit.js';
import type { RequestContext } from '../../http/context.js';
import { requireFound, routerFor } from '../../http/orpc.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { enqueueWithCompensation, getRuntimeEnvironmentBuildQueue } from '../../queue/producer.js';

const os = routerFor(runtimeEnvironmentsContract);
const envs = repo.platform;
const audit = domainAudit('runtime_environment');
const needEnv = async (c: RequestContext, id: string, p: PermissionId, l: ResourceAccessLevel = 'read') =>
  requireResource(
    c,
    await envs.getRuntimeEnvironmentRow(c.db, id),
    p,
    'runtime_environment',
    l,
    NOT_FOUND_MESSAGES.runtimeEnvironment,
  );

export const runtimeEnvironmentsRouter = os.router({
  list: os.list.handler(async ({ input: { query: q }, context: c }) =>
    requireCursorPage(
      await envs.listRuntimeEnvironmentPage(c.db, {
        access: await resourceAccessFilter(c, 'runtime_environments.read', 'runtime_environment', 'read'),
        ...cursorOption(q.cursor),
        limit: q.limit,
      }),
    ),
  ),
  create: os.create.handler(async ({ input: { body }, context: c }) => {
    const env = await envs.createRuntimeEnvironment(c.db, body, requireUser(c).businessId);
    await audit(c, 'created', env.id, { name: env.name });
    return env;
  }),
  detail: os.detail.handler(async ({ input: { params }, context: c }) =>
    envs.toRuntimeEnvironment(await needEnv(c, params.id, 'runtime_environments.read')),
  ),
  update: os.update.handler(async ({ input: { params, body }, context: c }) => {
    await needEnv(c, params.id, 'runtime_environments.update', 'manage');
    const env = requireFound(await envs.updateRuntimeEnvironment(c.db, params.id, body), 'runtimeEnvironment');
    await audit(c, 'updated', env.id, { name: env.name });
    return env;
  }),
  remove: os.remove.handler(async ({ input: { params }, context: c }) => {
    await needEnv(c, params.id, 'runtime_environments.delete', 'manage');
    if (!(await envs.deleteRuntimeEnvironment(c.db, params.id))) notFound('runtimeEnvironment');
    await audit(c, 'deleted', params.id);
  }),
  versions: os.versions.handler(async ({ input: { params }, context: c }) => {
    await needEnv(c, params.id, 'runtime_environments.read');
    return envs.listRuntimeEnvironmentVersions(c.db, params.id);
  }),
  build: os.build.handler(async ({ input: { params }, context: c }) => {
    await needEnv(c, params.id, 'runtime_environments.build', 'manage');
    const v = requireFound(
      await envs.enqueueRuntimeEnvironmentBuild(c.db, params.id, c.config.SANDBOX_IMAGE),
      'runtimeEnvironment',
    );
    await enqueueWithCompensation({
      queue: getRuntimeEnvironmentBuildQueue(),
      jobName: 'build',
      jobId: v.id,
      payload: { versionId: v.id },
      jobOptions: runtimeBuildEnqueueOptions(v.id),
      compensate: async () => {
        await envs.failRuntimeEnvironmentBuild(c.db, v.id, BUILD_ENQUEUE_FAILED_MESSAGE);
      },
      onError: () =>
        c.log.warn(
          { environmentId: params.id, versionId: v.id },
          `runtime environment build enqueue failed (queue ${RUNTIME_ENVIRONMENT_BUILDS_QUEUE})`,
        ),
      failureMessage: BUILD_ENQUEUE_FAILED_MESSAGE,
    });
    await audit(c, 'build.requested', params.id, { versionId: v.id });
    return v;
  }),
  versionDetail: os.versionDetail.handler(async ({ input: { params }, context: c }) => {
    await needEnv(c, params.id, 'runtime_environments.read');
    return requireFound(
      await envs.getRuntimeEnvironmentVersion(c.db, params.id, params.versionId),
      'runtimeEnvironmentVersion',
    );
  }),
  publish: os.publish.handler(async ({ input: { params, body }, context: c }) => {
    await needEnv(c, params.id, 'runtime_environments.publish', 'manage');
    const env = requireFound(
      await envs.publishRuntimeEnvironmentVersion(c.db, params.id, body.versionId),
      'runtimeEnvironment',
    );
    await audit(c, 'published', env.id, { versionId: body.versionId });
    return env;
  }),
});
