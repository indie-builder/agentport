import { runtimeEnvironmentsContract } from '@agentport/contract/runtime-environments';
import { BUILD_ENQUEUE_FAILED_MESSAGE, fail, NOT_FOUND_MESSAGES } from '@agentport/core';
import { repo } from '@agentport/db';
import {
  type PermissionId,
  type ResourceAccessLevel,
  RUNTIME_ENVIRONMENT_BUILDS_QUEUE,
  runtimeBuildEnqueueOptions,
} from '@agentport/shared';
import { implement } from '@orpc/server';
import { domainAudit, requireUser, resourceAccessFilter } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { cursorOption, requireCursorPage } from '../../http/pagination.js';
import { loadAuthorizedResource } from '../../http/route-helpers.js';
import { getRuntimeEnvironmentBuildQueue } from '../../queue/producer.js';

const os = implement(runtimeEnvironmentsContract).$context<RequestContext>();
const envs = repo.runtimeEnvironments;
const auditEnv = domainAudit('runtime_environment');

const authorizedEnvironment = (
  context: RequestContext,
  id: string,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
) =>
  loadAuthorizedResource({
    context,
    load: () => envs.getRuntimeEnvironmentRow(context.db, id),
    permissionId,
    kind: 'runtime_environment',
    level,
    resource: 'runtimeEnvironment',
  });

export const runtimeEnvironmentsRouter = os.router({
  list: os.list.handler(async ({ input, context }) => {
    const access = await resourceAccessFilter(
      context,
      'runtime_environments.read',
      'runtime_environment',
      'read',
    );
    return requireCursorPage(
      await envs.listRuntimeEnvironmentPage(context.db, {
        access,
        ...cursorOption(input.query.cursor),
        limit: input.query.limit,
      }),
    );
  }),
  create: os.create.handler(async ({ input, context }) => {
    const env = await envs.createRuntimeEnvironment(
      context.db,
      input.body,
      requireUser(context).businessId,
    );
    await auditEnv(context, 'created', env.id, { name: env.name });
    return env;
  }),
  detail: os.detail.handler(async ({ input, context }) =>
    envs.toRuntimeEnvironment(
      await authorizedEnvironment(context, input.params.id, 'runtime_environments.read', 'read'),
    ),
  ),
  update: os.update.handler(async ({ input, context }) => {
    await authorizedEnvironment(context, input.params.id, 'runtime_environments.update', 'manage');
    const env = await envs.updateRuntimeEnvironment(context.db, input.params.id, input.body);
    if (!env) fail('NOT_FOUND', NOT_FOUND_MESSAGES.runtimeEnvironment);
    await auditEnv(context, 'updated', env.id, { name: env.name });
    return env;
  }),
  remove: os.remove.handler(async ({ input, context }) => {
    await authorizedEnvironment(context, input.params.id, 'runtime_environments.delete', 'manage');
    if (!(await envs.deleteRuntimeEnvironment(context.db, input.params.id)))
      fail('NOT_FOUND', NOT_FOUND_MESSAGES.runtimeEnvironment);
    await auditEnv(context, 'deleted', input.params.id);
    return undefined;
  }),
  versions: os.versions.handler(async ({ input, context }) => {
    await authorizedEnvironment(context, input.params.id, 'runtime_environments.read', 'read');
    return envs.listRuntimeEnvironmentVersions(context.db, input.params.id);
  }),
  build: os.build.handler(async ({ input, context }) => {
    await authorizedEnvironment(context, input.params.id, 'runtime_environments.build', 'manage');
    const version = await envs.enqueueRuntimeEnvironmentBuild(
      context.db,
      input.params.id,
      context.config.SANDBOX_IMAGE,
    );
    if (!version) fail('NOT_FOUND', NOT_FOUND_MESSAGES.runtimeEnvironment);
    try {
      await getRuntimeEnvironmentBuildQueue().add(
        'build',
        { versionId: version.id },
        runtimeBuildEnqueueOptions(version.id),
      );
    } catch {
      await envs
        .failRuntimeEnvironmentBuild(context.db, version.id, BUILD_ENQUEUE_FAILED_MESSAGE)
        .catch(() => null);
      context.log.warn(
        { environmentId: input.params.id, versionId: version.id },
        `runtime environment build enqueue failed (queue ${RUNTIME_ENVIRONMENT_BUILDS_QUEUE})`,
      );
      fail('SERVICE_UNAVAILABLE', BUILD_ENQUEUE_FAILED_MESSAGE);
    }
    await auditEnv(context, 'build.requested', input.params.id, { versionId: version.id });
    return version;
  }),
  versionDetail: os.versionDetail.handler(async ({ input, context }) => {
    await authorizedEnvironment(context, input.params.id, 'runtime_environments.read', 'read');
    return (
      (await envs.getRuntimeEnvironmentVersion(
        context.db,
        input.params.id,
        input.params.versionId,
      )) ?? fail('NOT_FOUND', NOT_FOUND_MESSAGES.runtimeEnvironmentVersion)
    );
  }),
  publish: os.publish.handler(async ({ input, context }) => {
    await authorizedEnvironment(context, input.params.id, 'runtime_environments.publish', 'manage');
    const env = await envs.publishRuntimeEnvironmentVersion(
      context.db,
      input.params.id,
      input.body.versionId,
    );
    if (!env) fail('NOT_FOUND', NOT_FOUND_MESSAGES.runtimeEnvironment);
    await auditEnv(context, 'published', env.id, { versionId: input.body.versionId });
    return env;
  }),
});
