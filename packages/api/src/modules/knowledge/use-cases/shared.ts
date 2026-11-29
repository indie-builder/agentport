import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { AppError } from '@agentport/core';
import { type Database, repo, type schema } from '@agentport/db';
import type { KnowledgeJobPayload } from '@agentport/shared';
import type { Logger } from 'pino';
import type { Config } from '../../../config.js';
import { requireUser } from '../../../http/access.js';
import { actorOf, type RequestContext } from '../../../http/context.js';
import { PAYLOAD_TOO_LARGE_MESSAGE } from '../../../http/errors.js';
import { collectPages } from '../../../http/pagination.js';
import {
  createJob,
  enqueueKnowledgeJobAfterCommit,
  type KnowledgeDocumentRow,
} from '../service.js';

export const VERSION_NOT_IN_DOCUMENT_MESSAGE = '版本不存在或不属于该文档';
export const CHUNK_OVERLAP_INVALID_MESSAGE = '分块重叠必须小于分块长度';
export const FAQ_DISABLED_BASE_MESSAGE = '知识库已禁用，启用后再编辑 FAQ';
export const VERSION_PUBLISH_REQUIRED_MESSAGE = '发布需要 versionId 与 expectedVersionId';
export const DOCUMENT_NOT_IN_BASE_MESSAGE = '文档不属于该知识库';
export const FAQ_NOT_IN_BASE_MESSAGE = 'FAQ 不存在或不属于该知识库';
export const BATCH_ITEM_FAILED_MESSAGE = '操作失败';

export type KnowledgeDeps = {
  db: Database;
  config: Config;
  log: Logger;
  requestId: string;
  actor: string;
  businessId: string;
};

export function depsOf(context: RequestContext): KnowledgeDeps {
  return {
    db: context.db,
    config: context.config,
    log: context.log,
    requestId: context.requestId,
    actor: actorOf(context),
    businessId: requireUser(context).businessId,
  };
}

export type DocumentRow = KnowledgeDocumentRow;
export type VersionRow = typeof schema.knowledgeDocumentVersions.$inferSelect;
export type FullChunkRow = typeof schema.knowledgeChunks.$inferSelect;
export type BaseRow = NonNullable<Awaited<ReturnType<typeof repo.knowledge.getBase>>>;

export function assertBodyBytes(value: string, limit: number): void {
  if (Buffer.byteLength(value, 'utf8') > limit) {
    throw new AppError('PAYLOAD_TOO_LARGE', PAYLOAD_TOO_LARGE_MESSAGE);
  }
}

export function notFoundMessage(what: string): string {
  return `${what}不存在，可能已被删除；请刷新后重试`;
}

export function notFound(what: string): never {
  throw new AppError('NOT_FOUND', notFoundMessage(what));
}

export function fileTitle(filename: string): string {
  const withoutExtension = basename(filename).replace(/\.[^.]+$/, '');
  return (withoutExtension.length > 0 ? withoutExtension : filename).slice(0, 300);
}

export function collectChunks(db: Database, versionId: string): Promise<FullChunkRow[]> {
  return collectPages((options) => repo.knowledge.listChunks(db, versionId, options));
}

export async function copyVersionImages(
  sourceDir: string,
  targetDir: string,
  images: Array<{ name: string }>,
): Promise<void> {
  if (images.length === 0) return;
  await mkdir(targetDir, { recursive: true });
  for (const image of images) {
    try {
      await Bun.write(join(targetDir, image.name), Bun.file(join(sourceDir, image.name)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AppError('CONFLICT', `版本图片文件缺失：${image.name}`);
      }
      throw err;
    }
  }
}

export async function enqueue(
  deps: KnowledgeDeps,
  payload: KnowledgeJobPayload,
  refs: {
    baseId: string | null;
    documentId: string | null;
    sourceId?: string | null | undefined;
  },
) {
  const job = await createJob(deps.db, {
    baseId: refs.baseId,
    documentId: refs.documentId,
    ...(refs.sourceId === undefined ? {} : { sourceId: refs.sourceId }),
    payload,
  });
  await enqueueKnowledgeJobAfterCommit(deps.log, job);
  return job;
}

export async function enqueueSourceSync(deps: KnowledgeDeps, sourceId: string) {
  const created = await repo.knowledge.createSyncJob(deps.db, sourceId);
  if (created.status === 'not_found') notFound('来源');
  if (created.status === 'not_active') throw new AppError('CONFLICT', '来源未启用，无法同步');
  if (created.status === 'in_progress') {
    throw new AppError('CONFLICT', '该来源已有同步任务在进行中');
  }
  await enqueueKnowledgeJobAfterCommit(deps.log, created.job);
  return created;
}

export async function assertFolderInBase(
  deps: KnowledgeDeps,
  baseId: string,
  folderId: string | null,
): Promise<void> {
  if (!folderId) return;
  const folder = await repo.knowledge.getFolder(deps.db, folderId);
  if (!folder || folder.baseId !== baseId) {
    throw new AppError('INVALID_INPUT', '文件夹不存在或属于其他知识库');
  }
}
