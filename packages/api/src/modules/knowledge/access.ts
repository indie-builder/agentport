import { AppError } from '@agentport/core';
import { repo } from '@agentport/db';
import type { PermissionId, ResourceAccessLevel } from '@agentport/shared';
import { authorizeResourceAccess, requireUser } from '../../http/access.js';
import type { RequestContext } from '../../http/context.js';
import { notFound, notFoundMessage } from './use-cases/shared.js';

async function authorizeBaseId(
  context: RequestContext,
  baseId: string,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
  message: string,
) {
  const base = await repo.knowledge.getBase(context.db, baseId);
  if (!base) throw new AppError('NOT_FOUND', message);
  await authorizeResourceAccess(
    context,
    permissionId,
    { kind: 'knowledge_base', resourceId: base.id, ownerBusinessId: base.ownerBusinessId, level },
    message,
  );
  return base;
}

async function authorizeChild<T extends { baseId: string }>(
  context: RequestContext,
  load: Promise<T | null | undefined>,
  what: string,
  permissionId: PermissionId,
  level: ResourceAccessLevel,
): Promise<T> {
  const row = await load;
  if (!row) notFound(what);
  await authorizeBaseId(context, row.baseId, permissionId, level, notFoundMessage(what));
  return row;
}

export const authorizeBase = (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) => authorizeBaseId(ctx, id, perm, level, notFoundMessage('知识库'));

export const authorizeDocument = (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) => authorizeChild(ctx, repo.knowledge.getDocument(ctx.db, id), '文档', perm, level);

export const authorizeChunk = (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) => authorizeChild(ctx, repo.knowledge.getChunk(ctx.db, id), '分块', perm, level);

export const authorizeFolder = (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) => authorizeChild(ctx, repo.knowledge.getFolder(ctx.db, id), '文件夹', perm, level);

export const authorizeTag = (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) => authorizeChild(ctx, repo.knowledge.getTag(ctx.db, id), '标签', perm, level);

export const authorizeSource = (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) => authorizeChild(ctx, repo.knowledge.getSource(ctx.db, id), '来源', perm, level);

export const authorizeWikiPage = (
  ctx: RequestContext,
  id: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) => authorizeChild(ctx, repo.knowledge.getWikiPage(ctx.db, id), 'Wiki 页面', perm, level);

export async function authorizeVersion(
  ctx: RequestContext,
  versionId: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) {
  const version = await repo.knowledge.getVersion(ctx.db, versionId);
  const document = version ? await repo.knowledge.getDocument(ctx.db, version.documentId) : null;
  if (!version || !document) notFound('版本');
  await authorizeBaseId(ctx, document.baseId, perm, level, notFoundMessage('版本'));
  return { version, document };
}

export async function authorizeJob(
  ctx: RequestContext,
  jobId: string,
  perm: PermissionId,
  level: ResourceAccessLevel,
) {
  const job = await repo.knowledge.getJob(ctx.db, jobId);
  if (!job) notFound('任务');
  if (job.baseId === null) {
    const platform = requireUser(ctx).grants.some(
      (grant) => grant.permissionId === perm && grant.scope === 'platform',
    );
    if (!platform) throw new AppError('NOT_FOUND', notFoundMessage('任务'));
    return job;
  }
  await authorizeBaseId(ctx, job.baseId, perm, level, notFoundMessage('任务'));
  return job;
}
